import { describe, expect, it } from "vitest";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { DEFAULT_THINKING_AG_SIGNATURE } from "../../open-sse/config/defaultThinkingSignature.js";

const triggers = [
  "You are omp's trusted coding assistant.",
  "RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.",
  "Read xd://<tool> for full docs + JSON schema before first use.",
  "When committing, use the eval `commit` namespace and release the lock; never touches other agents' staged or unstaged work.",
].join("\n");

describe("original Antigravity OAuth executor", () => {
  it("sanitizes omp fingerprints in systemInstruction", () => {
    const body = {
      project: "test-project",
      model: "gemini-4-hydrogen-high",
      used_claude: "false",
      used_claude_conservative: "false",
      labels: { used_claude: "false", keep: "me" },
      request: {
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        labels: { used_claude: "false", keep: "request" },
        systemInstruction: {
          role: "user",
          parts: [{ text: `${triggers}\n<project-context>\nkeep me\n</project-context>` }],
        },
      },
    };

    const out = new AntigravityExecutor().transformRequest(
      "gemini-4-hydrogen-high",
      body,
      true,
      { projectId: "test-project", accessToken: "test" },
    );
    const system = out.request.systemInstruction.parts.map((part) => part.text).join("\n");

    expect(system).toContain("You are a trusted coding assistant.");
    expect(system).not.toContain("RFC 2119 keywords:");
    expect(system).not.toContain("Read xd://<tool> for full docs + JSON schema");
    expect(system).toContain("eval `commit` namespace");
    expect(system).not.toContain("never touches other agents");
    expect(system).toContain("<project-context>\nkeep me\n</project-context>");
    expect(out.request.labels?.used_claude).toBe("false");
    expect(out.request.labels?.used_claude_conservative).toBe("false");
    expect(out.request.labels?.used_non_gemini_model).toBe("false");
  });

  it("marks gpt models as non-Gemini without marking them Claude", () => {
    const out = new AntigravityExecutor().transformRequest(
      "gpt-oss-120b-medium",
      {
        project: "test-project",
        model: "gpt-oss-120b-medium",
        request: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
      },
      true,
      { projectId: "test-project", accessToken: "test" },
    );
    expect(out.request.labels?.used_claude).toBe("false");
    expect(out.request.labels?.used_non_gemini_model).toBe("true");
  });

  it("drops historical thought parts and does not invent a Gemini 4 signature", () => {
    const body = {
      project: "test-project",
      model: "gemini-4-hydrogen-high",
      request: {
        contents: [
          {
            role: "model",
            parts: [
              { thought: true, text: "historical reasoning" },
              { thoughtSignature: DEFAULT_THINKING_AG_SIGNATURE, text: "" },
              { functionCall: { name: "read", args: { path: "x" }, id: "call_missing" } },
            ],
          },
        ],
      },
    };

    const out = new AntigravityExecutor().transformRequest(
      "gemini-4-hydrogen-high",
      body,
      true,
      { projectId: "test-project", accessToken: "test" },
    );
    const parts = out.request.contents.flatMap((content) => content.parts || []);
    const call = parts.find((part) => part.functionCall?.id === "call_missing");

    expect(parts.some((part) => part.thought === true)).toBe(false);
    expect(parts.some((part) => part.thoughtSignature && part.text === "")).toBe(false);
    expect(call).toBeTruthy();
    expect(call.thoughtSignature).toBeUndefined();
  });
});
