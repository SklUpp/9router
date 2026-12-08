import { describe, expect, it } from "vitest";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { getGeminiTextThoughtSignatureSync, getGeminiThoughtSignatureSync } from "../../open-sse/services/thoughtSignatureStore.js";

function translate(parts, sessionId = null, base = null) {
  return translateNonStreamingResponse(
    {
      response: {
        modelVersion: "gemini-4-hydrogen-high",
        candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
      },
    },
    FORMATS.ANTIGRAVITY,
    FORMATS.OPENAI,
    null,
    sessionId,
    base,
  );
}

describe("Antigravity non-streaming signatures", () => {
  it("stores a standalone tool signature against the returned call id", () => {
    const out = translate([
      { text: "", thoughtSignature: "NONSTREAM_TOOL_SIG" },
      { functionCall: { name: "read", args: { path: "a" } } },
    ]);
    const id = out.choices[0].message.tool_calls[0].id;
    expect(getGeminiThoughtSignatureSync(id, null, "gemini-4-hydrogen-high")).toBe("NONSTREAM_TOOL_SIG");
  });

  it("carries a thought-part signature onto the following function call", () => {
    const out = translate([
      { thought: true, text: "thinking", thoughtSignature: "THOUGHT_SIG" },
      { functionCall: { name: "edit", args: {} } },
    ]);
    const id = out.choices[0].message.tool_calls[0].id;
    expect(getGeminiThoughtSignatureSync(id, null, "gemini-4-hydrogen-high")).toBe("THOUGHT_SIG");
  });

  it("does not attach an empty thought signature to final text", () => {
    translate(
      [
        { thought: true, text: "", thoughtSignature: "EMPTY_THOUGHT_SIG" },
        { text: "visible answer" },
      ],
      "empty-thought-session",
      new Map(),
    );
    expect(getGeminiTextThoughtSignatureSync("visible answer", "empty-thought-session", "gemini-4-hydrogen-high", 0)).toBeNull();
  });

  it("does not evaluate Gemini signature state in the Claude branch", () => {
    const out = translateNonStreamingResponse(
      { content: [{ type: "text", text: "claude answer" }] },
      FORMATS.CLAUDE,
      FORMATS.OPENAI,
      null,
      "claude-session",
    );
    expect(out.choices[0].message.content).toBe("claude answer");
  });

  it("keeps a text-part signature off a later unsigned tool call", () => {
    const out = translate(
      [
        { text: "nonstream answer", thoughtSignature: "NONSTREAM_TEXT_SIG" },
        { functionCall: { name: "write", args: {} } },
      ],
      "nonstream-session",
      new Map([["nonstream answer", 0]]),
    );
    const id = out.choices[0].message.tool_calls[0].id;
    expect(getGeminiThoughtSignatureSync(id, null, "gemini-4-hydrogen-high")).toBeNull();
    expect(getGeminiTextThoughtSignatureSync("nonstream answer", "nonstream-session", "gemini-4-hydrogen-high", 0)).toBe("NONSTREAM_TEXT_SIG");
  });
});
