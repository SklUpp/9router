import { makeKv } from "../../src/lib/db/helpers/kvStore.js";
import { createHash } from "node:crypto";

const MAX_SIGNATURES = 2000;
const MAX_PERSISTED_SIGNATURES = 10_000;
const MEMORY_TTL_MS = 1000 * 60 * 60; // 1 hour
const PERSISTED_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const SCOPE = "gemini_thought_signatures";

const signatureKv = makeKv(SCOPE);
const memorySignatures = new Map();
let pruneCounter = 0;

/**
 * Model family that produced / will consume a signature. Antigravity serves Gemini and Claude
 * models behind the same API, and each backend only accepts its own signatures: a Claude
 * signature replayed to Gemini fails with 400 "Corrupted thought signature." (and vice versa).
 */
export function signatureFamily(model) {
  const m = typeof model === "string" ? model.toLowerCase() : "";
  if (!m) return null;
  if (m.includes("claude")) return "claude";
  if (m.includes("gemini")) return "gemini";
  return m;
}

// Entries stored before families were recorded (no `family`) stay usable for any model.
function isCompatible(entry, family) {
  return !entry.family || !family || entry.family === family;
}

function pruneMemoryExpired() {
  const now = Date.now();
  for (const [key, value] of memorySignatures.entries()) {
    if (value.expiresAt <= now) {
      memorySignatures.delete(key);
    }
  }

  while (memorySignatures.size > MAX_SIGNATURES) {
    const oldestKey = memorySignatures.keys().next().value;
    if (!oldestKey) break;
    memorySignatures.delete(oldestKey);
  }
}

async function maybePrunePersisted() {
  pruneCounter++;
  if (pruneCounter % 100 !== 0) return;

  try {
    const all = await signatureKv.getAll();
    const keys = Object.keys(all);
    const now = Date.now();
    const expiredKeys = [];
    const valid = [];

    for (const k of keys) {
      const entry = all[k];
      if (!entry || typeof entry.signature !== "string" || (entry.expiresAt && entry.expiresAt <= now)) {
        expiredKeys.push(k);
      } else {
        valid.push({ key: k, createdAt: entry.createdAt || 0 });
      }
    }

    for (const k of expiredKeys) {
      await signatureKv.remove(k).catch(() => {});
    }

    if (valid.length > MAX_PERSISTED_SIGNATURES) {
      valid.sort((a, b) => b.createdAt - a.createdAt);
      const toRemove = valid.slice(MAX_PERSISTED_SIGNATURES);
      for (const item of toRemove) {
        await signatureKv.remove(item.key).catch(() => {});
      }
    }
  } catch {
    // Fail-open
  }
}

const textSignatureMemory = new Map();
const MAX_TEXT_KEYS = 2000;
const MAX_TEXT_OCCURRENCES = 64;
// Bounded fail-closed memory for evicted text keys. False positives only drop a signature;
// false negatives are impossible until the filter saturates, which also fails closed.
const TEXT_BLOOM_BITS = 1 << 22;
const textBloom = Buffer.alloc(TEXT_BLOOM_BITS / 8);

function bloomPositions(key) {
  const digest = createHash("sha256").update(key).digest();
  return [0, 8, 16].map((offset) => digest.readUInt32LE(offset) % TEXT_BLOOM_BITS);
}

function bloomAdd(key) {
  for (const bit of bloomPositions(key)) textBloom[bit >> 3] |= 1 << (bit & 7);
}

function bloomHas(key) {
  return bloomPositions(key).every((bit) => textBloom[bit >> 3] & (1 << (bit & 7)));
}

function pruneTextMemory() {
  const now = Date.now();
  for (const [key, record] of textSignatureMemory) {
    // Never delete or compact slots: the record's base/list length is the absolute turn position.
    // Expired slots stay as gaps so a later occurrence cannot be replayed onto an earlier turn.
    if (!record.list.some((entry) => entry && entry.expiresAt > now)) {
      record.list = record.list.map(() => null);
    }
  }
  while (textSignatureMemory.size > MAX_TEXT_KEYS) {
    const oldest = textSignatureMemory.keys().next().value;
    if (!oldest) break;
    // Eviction is fail-closed: remember the key in a bounded filter so a later same-text
    // occurrence cannot be replayed onto an earlier turn whose offset was discarded.
    bloomAdd(oldest);
    textSignatureMemory.delete(oldest);
  }
}

function collectAssistantTexts(body) {
  const texts = [];
  const add = (text) => {
    if (typeof text === "string" && text) texts.push(text);
  };
  const readContent = (content) => {
    if (typeof content === "string") return add(content);
    if (!Array.isArray(content)) return;
    let text = "";
    for (const part of content) {
      if (typeof part === "string") text += part;
      else if (part && typeof part.text === "string" && !part.thought) text += part.text;
    }
    add(text);
  };
  const walk = (messages) => {
    if (!Array.isArray(messages)) return;
    for (const message of messages) {
      if (!message) continue;
      if (message.role === "assistant" || message.role === "model") readContent(message.content ?? message.parts);
    }
  };
  walk(body?.messages);
  walk(body?.contents);
  walk(body?.request?.contents);
  walk(body?.input);
  return texts;
}

/** Count assistant/model text occurrences already present in the outbound request history. */
export function buildTextOccurrenceBase(body) {
  const counts = new Map();
  for (const text of collectAssistantTexts(body)) {
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  return counts;
}

/** Assistant texts with their absolute occurrence indexes, for migrating signatures to an alias. */
export function assistantTextHistoryItems(body) {
  const counts = new Map();
  return collectAssistantTexts(body).map((text) => {
    const occurrence = counts.get(text) || 0;
    counts.set(text, occurrence + 1);
    return { text, occurrence };
  });
}

/** Copy a conversation's earlier text signatures into its new assistant-text alias session. */
export function copyGeminiTextThoughtSignatures(items, fromSession, toSession, model = null) {
  if (!fromSession || !toSession || fromSession === toSession) return;
  for (const item of items || []) {
    const signature = getGeminiTextThoughtSignatureSync(item.text, fromSession, model, item.occurrence);
    if (signature) storeGeminiTextThoughtSignature(item.text, signature, toSession, model, item.occurrence);
  }
}

/**
 * Session-scoped key for a text-part signature; identical text in another session must not collide.
 */
export function textThoughtSignatureKey(text, sessionId = null) {
  if (!sessionId) return null;
  return `text:${String(sessionId)}:${createHash("sha256").update(String(text)).digest("hex")}`;
}

/**
 * Record one assistant text occurrence. A null signature is a placeholder so unsigned turns
 * keep their position and cannot shift a later signature onto the wrong text.
 */
export function storeGeminiTextThoughtSignature(text, signature, sessionId = null, model = null, occurrenceBase = 0) {
  const key = textThoughtSignatureKey(text, sessionId);
  if (!key) return;
  pruneTextMemory();
  if (bloomHas(key)) return;
  const entry = {
    signature: typeof signature === "string" && signature ? signature : null,
    family: signatureFamily(model),
    expiresAt: Date.now() + MEMORY_TTL_MS,
  };
  const record = textSignatureMemory.get(key) || { base: occurrenceBase, list: [] };
  if (record.list.length === 0) record.base = occurrenceBase;
  const index = occurrenceBase - record.base;
  if (index < 0) return;
  if (index > MAX_TEXT_OCCURRENCES * 2) {
    // Huge jump (e.g. very long identical history): keep only the tail, no giant array.
    record.base = occurrenceBase - MAX_TEXT_OCCURRENCES + 1;
    record.list = Array.from({ length: MAX_TEXT_OCCURRENCES - 1 }, () => null);
    record.list.push(entry);
  } else {
    while (record.list.length < index) record.list.push(null);
    record.list[index] = entry;
    while (record.list.length > MAX_TEXT_OCCURRENCES) {
      record.list.shift();
      record.base++;
    }
  }
  textSignatureMemory.set(key, record);
}

export function getGeminiTextThoughtSignatureSync(text, sessionId = null, model = null, occurrence = 0) {
  const key = textThoughtSignatureKey(text, sessionId);
  if (!key) return null;
  pruneTextMemory();
  const record = textSignatureMemory.get(key);
  if (!record) return null;
  const entry = record.list[occurrence - record.base];
  return entry && entry.signature && entry.expiresAt > Date.now() && isCompatible(entry, signatureFamily(model))
    ? entry.signature
    : null;
}

/**
 * Store a thought signature for a tool_call_id with optional sessionId namespace (RAM + SQLite async).
 * `model` is the model that produced the signature; lookups for another model family skip it.
 */
export function storeGeminiThoughtSignature(toolCallId, signature, sessionId = null, model = null) {
  if (typeof toolCallId !== "string" || !toolCallId) return;
  if (typeof signature !== "string" || !signature) return;

  const now = Date.now();
  const family = signatureFamily(model);
  pruneMemoryExpired();

  const keys = [];
  if (sessionId && typeof sessionId === "string") {
    keys.push(`${sessionId}:${toolCallId}`);
  }
  keys.push(toolCallId);

  for (const k of keys) {
    memorySignatures.set(k, {
      signature,
      family,
      expiresAt: now + MEMORY_TTL_MS,
    });

    // Async persist to SQLite kv table without blocking
    signatureKv.set(k, {
      signature,
      family,
      createdAt: now,
      expiresAt: now + PERSISTED_TTL_MS,
    }).catch(() => {});
  }

  maybePrunePersisted().catch(() => {});
}

/**
 * Retrieve a thought signature by tool_call_id (RAM first, then SQLite fallback).
 * `model` is the target model; signatures produced by another model family are ignored.
 */
export async function getGeminiThoughtSignature(toolCallId, sessionId = null, model = null) {
  if (typeof toolCallId !== "string" || !toolCallId) return null;

  const family = signatureFamily(model);
  pruneMemoryExpired();

  if (sessionId && typeof sessionId === "string") {
    const sessionKey = `${sessionId}:${toolCallId}`;
    const sessionEntry = memorySignatures.get(sessionKey);
    if (sessionEntry && sessionEntry.expiresAt > Date.now() && isCompatible(sessionEntry, family)) {
      return sessionEntry.signature;
    }
  }

  const entry = memorySignatures.get(toolCallId);
  if (entry && entry.expiresAt > Date.now() && isCompatible(entry, family)) {
    return entry.signature;
  }

  try {
    if (sessionId && typeof sessionId === "string") {
      const sessionKey = `${sessionId}:${toolCallId}`;
      const sessionRow = await signatureKv.get(sessionKey);
      if (sessionRow && typeof sessionRow.signature === "string" && (!sessionRow.expiresAt || sessionRow.expiresAt > Date.now()) && isCompatible(sessionRow, family)) {
        memorySignatures.set(sessionKey, {
          signature: sessionRow.signature,
          family: sessionRow.family || null,
          expiresAt: Date.now() + MEMORY_TTL_MS,
        });
        return sessionRow.signature;
      }
    }

    const row = await signatureKv.get(toolCallId);
    if (row && typeof row.signature === "string") {
      if (row.expiresAt && row.expiresAt <= Date.now()) {
        signatureKv.remove(toolCallId).catch(() => {});
        return null;
      }
      if (!isCompatible(row, family)) return null;
      memorySignatures.set(toolCallId, {
        signature: row.signature,
        family: row.family || null,
        expiresAt: Date.now() + MEMORY_TTL_MS,
      });
      return row.signature;
    }
  } catch {
    // Fail-open
  }

  return null;
}

/**
 * Synchronous get from RAM cache only (for sync translators).
 * `model` is the target model; signatures produced by another model family are ignored.
 */
export function getGeminiThoughtSignatureSync(toolCallId, sessionId = null, model = null) {
  if (typeof toolCallId !== "string" || !toolCallId) return null;
  const family = signatureFamily(model);
  pruneMemoryExpired();

  if (sessionId && typeof sessionId === "string") {
    const sessionKey = `${sessionId}:${toolCallId}`;
    const sessionEntry = memorySignatures.get(sessionKey);
    if (sessionEntry && sessionEntry.expiresAt > Date.now() && isCompatible(sessionEntry, family)) {
      return sessionEntry.signature;
    }
  }

  const entry = memorySignatures.get(toolCallId);
  if (entry && entry.expiresAt > Date.now() && isCompatible(entry, family)) {
    return entry.signature;
  }
  return null;
}
