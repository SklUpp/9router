import { describe, expect, it } from "vitest";
import { openaiToAntigravityRequest, openaiToGeminiRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { storeGeminiThoughtSignature } from "../../open-sse/services/thoughtSignatureStore.js";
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
    const state = {};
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
