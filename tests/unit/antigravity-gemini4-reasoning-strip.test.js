import { describe, expect, it } from "vitest";
import { openaiToAntigravityRequest, openaiToGeminiRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { buildTextOccurrenceBase, storeGeminiThoughtSignature, storeGeminiTextThoughtSignature } from "../../open-sse/services/thoughtSignatureStore.js";
import { assistantTextSessionAlias, resolveSessionId } from "../../open-sse/utils/sessionManager.js";
import { geminiToOpenAIResponse } from "../../open-sse/translator/response/gemini-to-openai.js";

const requestBody = () => ({
  messages: [
    { role: "system", content: "You are Antigravity." },
    { role: "user", content: "find the file" },
    {
      role: "assistant",
      content: "",
      reasoning_content: "One very long historical thought that must not be replayed.",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "search", arguments: "{\"q\":\"file\"}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "found" },
    { role: "user", content: "continue" },
  ],
});

const assistantParts = (request) =>
  request.contents
    .filter((content) => content.role === "model")
    .flatMap((content) => content.parts || []);

describe("Gemini 4 historical reasoning replay", () => {
  it("drops replayed thought text and its signature-only part", () => {
    storeGeminiThoughtSignature("call_1", "REAL_GEMINI4_SIGNATURE", null, "gemini-4-hydrogen-high");
    const assistant = assistantParts(openaiToGeminiRequest("gemini-4-hydrogen-high", requestBody(), true));

    expect(assistant.some((part) => part.thought === true)).toBe(false);
    expect(assistant.some((part) => part.thoughtSignature && part.text === "")).toBe(false);

    const call = assistant.find((part) => part.functionCall?.id === "call_1");
    expect(call).toBeTruthy();
    expect(call.thoughtSignature).toBe("REAL_GEMINI4_SIGNATURE");
  });

  it("does not invent a signature when the real one is missing", () => {
    const body = requestBody();
    body.messages[2].tool_calls[0].id = "call_without_signature";
    const assistant = assistantParts(openaiToGeminiRequest("gemini-4-hydrogen-high", body, true));
    const call = assistant.find((part) => part.functionCall?.id === "call_without_signature");

    expect(call).toBeTruthy();
    expect(call.thoughtSignature).toBeUndefined();
  });

  it("does the same through the Antigravity envelope", () => {
    const request = openaiToAntigravityRequest("gemini-4-hydrogen-high", requestBody(), true);
    const assistant = assistantParts(request.request);

    expect(assistant.some((part) => part.thought === true)).toBe(false);
    expect(assistant.some((part) => part.thoughtSignature && part.text === "")).toBe(false);
  });

  it("keeps the existing replay for non-Gemini-4 models", () => {
    const assistant = assistantParts(openaiToGeminiRequest("gemini-3.8-flash-high", requestBody(), true));

    expect(assistant.some((part) => part.thought === true && part.text.includes("historical thought"))).toBe(true);
  });
});

describe("Gemini 4 streaming thought signatures", () => {
  it("carries a standalone signature part onto the following functionCall", () => {
    const state = { sessionId: "text-sig-test" };
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "stream-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ thought: true, text: "", thoughtSignature: "STREAM_SIG" }] } }],
        },
      },
      state,
    );
    const chunks = geminiToOpenAIResponse(
      {
        response: {
          responseId: "stream-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "read", args: { path: "a" } } }] } }],
        },
      },
      state,
    );
    const toolCall = chunks.flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls || [])[0];
    expect(toolCall?.id).toBeTruthy();

    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "read" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              { id: toolCall.id, type: "function", function: { name: "read", arguments: "{\"path\":\"a\"}" } },
            ],
          },
          { role: "tool", tool_call_id: toolCall.id, content: "ok" },
        ],
      },
      true,
    );
    const call = request.contents.flatMap((content) => content.parts || []).find((part) => part.functionCall);
    expect(call?.thoughtSignature).toBe("STREAM_SIG");
  });
});

describe("Gemini 4 final text signatures", () => {
  it("binds a separate signature-only part to the text streamed before it", () => {
    const state = { sessionId: "text-sig-test" };
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "text-sig-2",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "split final answer" }] } }],
        },
      },
      state,
    );
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "text-sig-2",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "", thoughtSignature: "TEXT_SIG_2" }] }, finishReason: "STOP" }],
        },
      },
      state,
    );
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "answer" },
          { role: "assistant", content: "split final answer" },
          { role: "user", content: "next" },
        ],
      },
      true,
      { _clientSessionId: "text-sig-test" },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "split final answer");
    expect(modelText?.thoughtSignature).toBe("TEXT_SIG_2");
  });

  it("replaces the same occurrence when a retry regenerates identical text", () => {
    storeGeminiTextThoughtSignature("retry answer", "FIRST_SIG", "retry-session", "gemini-4-hydrogen-high", 0);
    storeGeminiTextThoughtSignature("retry answer", "RETRY_SIG", "retry-session", "gemini-4-hydrogen-high", 0);
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "retry answer" },
          { role: "user", content: "two" },
        ],
      },
      true,
      { _clientSessionId: "retry-session" },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "retry answer");
    expect(modelText?.thoughtSignature).toBe("RETRY_SIG");
  });

  it("associates a mid-stream signature with the completed assistant text", () => {
    const state = { sessionId: "partial-session" };
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "partial-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "part ", thoughtSignature: "PARTIAL_SIG" }] } }],
        },
      },
      state,
    );
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "partial-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "two" }] }, finishReason: "STOP" }],
        },
      },
      state,
    );
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "part two" },
          { role: "user", content: "next" },
        ],
      },
      true,
      { _clientSessionId: "partial-session" },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "part two");
    expect(modelText?.thoughtSignature).toBe("PARTIAL_SIG");
  });

  it("does not reuse a standalone tool signature as a text signature", () => {
    const state = { sessionId: "tool-sig-session" };
    const send = (candidate) =>
      geminiToOpenAIResponse(
        { response: { responseId: "tool-sig-1", modelVersion: "gemini-4-hydrogen-high", candidates: [candidate] } },
        state,
      );
    send({ content: { role: "model", parts: [{ text: "before call" }] } });
    send({ content: { role: "model", parts: [{ text: "", thoughtSignature: "TOOL_ONLY_SIG" }] } });
    send({ content: { role: "model", parts: [{ functionCall: { id: "call_1", name: "read", args: { path: "a" } } }] } });
    send({ content: { role: "model", parts: [] }, finishReason: "STOP" });
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "read" },
          {
            role: "assistant",
            content: "before call",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"a\"}" } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "ok" },
        ],
      },
      true,
      { _clientSessionId: "tool-sig-session" },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "before call");
    expect(modelText?.thoughtSignature).toBeUndefined();
  });

  it("keeps a signature attached directly to text when a function call follows", () => {
    const state = { sessionId: "text-tool-session" };
    const send = (candidate) =>
      geminiToOpenAIResponse(
        { response: { responseId: "text-tool-1", modelVersion: "gemini-4-hydrogen-high", candidates: [candidate] } },
        state,
      );
    send({ content: { role: "model", parts: [{ text: "signed text", thoughtSignature: "TEXT_WITH_CALL_SIG" }] } });
    send({ content: { role: "model", parts: [{ functionCall: { id: "call_2", name: "read", args: {} } }] } });
    send({ content: { role: "model", parts: [] }, finishReason: "STOP" });
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "read" },
          {
            role: "assistant",
            content: "signed text",
            tool_calls: [{ id: "call_2", type: "function", function: { name: "read", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "call_2", content: "ok" },
        ],
      },
      true,
      { _clientSessionId: "text-tool-session" },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "signed text");
    expect(modelText?.thoughtSignature).toBe("TEXT_WITH_CALL_SIG");
  });

  it("counts Responses API input history for the occurrence base", () => {
    const base = buildTextOccurrenceBase({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "one" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "same answer" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "two" }] },
      ],
    });
    expect(base.get("same answer")).toBe(1);
  });

  it("replays the first answer signature after the session alias switch", () => {
    const text = "This is the first assistant answer with enough characters for an anchor.";
    const first = resolveSessionId({ body: { messages: [{ role: "user", content: "first prompt" }] }, connectionId: "alias-conn", scope: "antigravity" });
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "alias-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text, thoughtSignature: "ALIAS_SIG" }] }, finishReason: "STOP" }],
        },
      },
      { sessionId: first },
    );
    const next = resolveSessionId({
      body: { messages: [{ role: "user", content: "first prompt" }, { role: "assistant", content: text }] },
      connectionId: "alias-conn",
      scope: "antigravity",
    });
    expect(next).not.toBe(first);
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      { messages: [{ role: "user", content: "first prompt" }, { role: "assistant", content: text }, { role: "user", content: "next" }] },
      true,
      { _clientSessionId: next },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === text);
    expect(modelText?.thoughtSignature).toBe("ALIAS_SIG");
  });

  it("migrates earlier short answers when their combined history creates the alias", () => {
    const firstText = "short answer one with enough chars";
    const secondText = "short answer two with enough chars";
    const first = resolveSessionId({ body: { messages: [{ role: "user", content: "short prompt" }] }, connectionId: "short-conn", scope: "antigravity" });
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "short-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: firstText, thoughtSignature: "SHORT_SIG_1" }] }, finishReason: "STOP" }],
        },
      },
      { sessionId: first },
    );
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "short-2",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: secondText, thoughtSignature: "SHORT_SIG_2" }] }, finishReason: "STOP" }],
        },
      },
      {
        sessionId: first,
        sessionBase: first,
        assistantHistory: firstText,
        assistantTextItems: [{ text: firstText, occurrence: 0 }],
      },
    );
    const next = assistantTextSessionAlias(first, `${firstText}${secondText}`);
    expect(next).toBeTruthy();
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "short prompt" },
          { role: "assistant", content: firstText },
          { role: "user", content: "again" },
          { role: "assistant", content: secondText },
          { role: "user", content: "next" },
        ],
      },
      true,
      { _clientSessionId: next },
    );
    const signatures = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .filter((part) => part.text === firstText || part.text === secondText)
      .map((part) => part.thoughtSignature);
    expect(signatures).toEqual(["SHORT_SIG_1", "SHORT_SIG_2"]);
  });

  it("replays text signatures through the Antigravity request wrapper", () => {
    storeGeminiTextThoughtSignature("wrapper answer", "WRAPPER_SIG", "wrapper-sig-session", "gemini-3.8-flash-high", 0);
    const envelope = openaiToAntigravityRequest(
      "gemini-3.8-flash-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "wrapper answer" },
          { role: "user", content: "two" },
        ],
      },
      true,
      {
        projectId: "p",
        _clientSessionId: "upstream-session",
        _signatureSessionId: "wrapper-sig-session",
      },
    );
    const modelText = envelope.request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "wrapper answer");
    expect(modelText?.thoughtSignature).toBe("WRAPPER_SIG");
  });

  it("uses request history as the occurrence base after a restart", () => {
    const body = {
      messages: [
        { role: "user", content: "one" },
        { role: "assistant", content: "same answer" },
        { role: "user", content: "two" },
      ],
    };
    const base = buildTextOccurrenceBase(body).get("same answer");
    storeGeminiTextThoughtSignature("same answer", "RESTART_SIG", "restart-session", "gemini-4-hydrogen-high", base);
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "same answer" },
          { role: "user", content: "two" },
          { role: "assistant", content: "same answer" },
          { role: "user", content: "three" },
        ],
      },
      true,
      { _clientSessionId: "restart-session" },
    );
    const signatures = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .filter((part) => part.text === "same answer")
      .map((part) => part.thoughtSignature);
    expect(signatures).toEqual([undefined, "RESTART_SIG"]);
  });

  it("fails closed after a whole text-signature key is evicted", () => {
    for (let i = 0; i < 2001; i++) {
      storeGeminiTextThoughtSignature(`bulk ${i}`, `BULK_SIG_${i}`, "bulk-session", "gemini-4-hydrogen-high", 0);
    }
    storeGeminiTextThoughtSignature("bulk 0", "LATE_SIG", "bulk-session", "gemini-4-hydrogen-high");
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "bulk 0" },
          { role: "user", content: "two" },
          { role: "assistant", content: "bulk 0" },
          { role: "user", content: "three" },
        ],
      },
      true,
      { _clientSessionId: "bulk-session" },
    );
    const signatures = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .filter((part) => part.text === "bulk 0")
      .map((part) => part.thoughtSignature);
    expect(signatures).toEqual([undefined, undefined]);
  });

  it("keeps later signatures aligned after the oldest slots are evicted", () => {
    for (let i = 0; i < 65; i++) {
      storeGeminiTextThoughtSignature("evicted text", `EVICT_SIG_${i}`, "evict-session", "gemini-4-hydrogen-high", i);
    }
    const messages = [];
    for (let i = 0; i < 65; i++) {
      messages.push({ role: "user", content: `u${i}` }, { role: "assistant", content: "evicted text" });
    }
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      { messages: [...messages, { role: "user", content: "done" }] },
      true,
      { _clientSessionId: "evict-session" },
    );
    const signatures = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .filter((part) => part.text === "evicted text")
      .map((part) => part.thoughtSignature);
    expect(signatures[0]).toBeUndefined();
    expect(signatures[1]).toBe("EVICT_SIG_1");
    expect(signatures[64]).toBe("EVICT_SIG_64");
  });

  it("does not shift a signature onto an earlier unsigned turn", () => {
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "unsigned-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "same answer" }] }, finishReason: "STOP" }],
        },
      },
      { sessionId: "position-session", textOccurrenceBase: new Map([["same answer", 0]]) },
    );
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "signed-2",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "same answer", thoughtSignature: "SECOND_SIG" }] }, finishReason: "STOP" }],
        },
      },
      { sessionId: "position-session", textOccurrenceBase: new Map([["same answer", 1]]) },
    );
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "same answer" },
          { role: "user", content: "two" },
          { role: "assistant", content: "same answer" },
          { role: "user", content: "three" },
        ],
      },
      true,
      { _clientSessionId: "position-session" },
    );
    const signatures = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .filter((part) => part.text === "same answer")
      .map((part) => part.thoughtSignature);
    expect(signatures).toEqual([undefined, "SECOND_SIG"]);
  });

  it("does not leak a text signature to another session", () => {
    const state = { sessionId: "session-a" };
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "leak-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "shared answer", thoughtSignature: "SESSION_A_SIG" }] }, finishReason: "STOP" }],
        },
      },
      state,
    );
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "shared answer" },
          { role: "user", content: "two" },
        ],
      },
      true,
      { _clientSessionId: "session-b" },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "shared answer");
    expect(modelText?.thoughtSignature).toBeUndefined();
  });

  it("keeps distinct signatures for repeated identical assistant text", () => {
    for (const [i, id, sig] of [[0, "repeat-1", "REPEAT_SIG_1"], [1, "repeat-2", "REPEAT_SIG_2"]]) {
      const state = { sessionId: "repeat-session", textOccurrenceBase: new Map([["same answer", i]]) };
      geminiToOpenAIResponse(
        {
          response: {
            responseId: id,
            modelVersion: "gemini-4-hydrogen-high",
            candidates: [{ content: { role: "model", parts: [{ text: "same answer", thoughtSignature: sig }] }, finishReason: "STOP" }],
          },
        },
        state,
      );
    }
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "same answer" },
          { role: "user", content: "two" },
          { role: "assistant", content: "same answer" },
          { role: "user", content: "three" },
        ],
      },
      true,
      { _clientSessionId: "repeat-session" },
    );
    const signatures = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .filter((part) => part.text === "same answer")
      .map((part) => part.thoughtSignature);
    expect(signatures).toEqual(["REPEAT_SIG_1", "REPEAT_SIG_2"]);
  });

  it("replays a signed assistant text part on the next user turn", () => {
    const state = { sessionId: "text-sig-test" };
    geminiToOpenAIResponse(
      {
        response: {
          responseId: "text-sig-1",
          modelVersion: "gemini-4-hydrogen-high",
          candidates: [{ content: { role: "model", parts: [{ text: "signed final answer", thoughtSignature: "TEXT_SIG_1" }] }, finishReason: "STOP" }],
        },
      },
      state,
    );
    const request = openaiToGeminiRequest(
      "gemini-4-hydrogen-high",
      {
        messages: [
          { role: "user", content: "answer" },
          { role: "assistant", content: "signed final answer" },
          { role: "user", content: "next" },
        ],
      },
      true,
      { _clientSessionId: "text-sig-test" },
    );
    const modelText = request.contents
      .filter((content) => content.role === "model")
      .flatMap((content) => content.parts || [])
      .find((part) => part.text === "signed final answer");
    expect(modelText?.thoughtSignature).toBe("TEXT_SIG_1");
  });
});
