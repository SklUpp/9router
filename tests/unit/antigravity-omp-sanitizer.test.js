import { describe, expect, it } from "vitest";
import { sanitizeOmpAntigravityText } from "../../open-sse/utils/antigravitySanitizer.js";

const triggers = [
  "You are omp's trusted coding assistant.",
  "RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.",
  "Read xd://<tool> for full docs + JSON schema before first use.",
  "Write JSON args as `content` to xd://<tool> via `write`. Invalid args return schema in error → fix/retry.",
  "When committing, use the eval `commit` namespace and release the lock; never touches other agents' staged or unstaged work.",
  "Normative modals: MUST, NEVER, SHOULD, MAY. The RFC 2119 word IS the instruction.",
  "<system-conventions>RFC rules</system-conventions>",
  "<critical>Do not stop.</critical>",
  "Oh My Pi coding harness and omp Live",
  "type write = (_: {",
  "  content: string;",
  "});",
];
const project = "<project-context>\nKeep You are omp's trusted coding assistant. verbatim\n</project-context>";

describe("Antigravity omp prompt sanitizer", () => {
  it("removes the known omp rejection fingerprints but keeps project context", () => {
    const input = [...triggers, project].join("\n");
    const output = sanitizeOmpAntigravityText(input);

    expect(output).toContain("You are a trusted coding assistant.");
    expect(output).not.toContain("RFC 2119 keywords:");
    expect(output).not.toContain("Read xd://<tool> for full docs + JSON schema");
    expect(output).not.toContain("Write JSON args as `content`");
    expect(output).toContain("eval `commit` namespace");
    expect(output).not.toContain("never touches other agents");
    expect(output).toContain("records only changes you made");
    expect(output).not.toContain("<system-conventions>");
    expect(output).not.toContain("Oh My Pi coding harness");
    expect(output).toContain("omp Live");
    expect(output).toContain("<conventions>RFC rules</conventions>");
    expect(output).toContain("<critical>Do not stop.</critical>");
    expect(output).not.toContain("type write = (_: {");
    expect(output).toContain(project);
  });

  it("keeps the tail of an incomplete tool declaration", () => {
    const input = ["type write = (_: {", "  content: string;", project].join("\n");
    const output = sanitizeOmpAntigravityText(input);
    expect(output).toContain("type write = (_: {");
    expect(output).toContain(project);
  });

  it("is idempotent", () => {
    const once = sanitizeOmpAntigravityText([...triggers, project].join("\n"));
    expect(sanitizeOmpAntigravityText(once)).toBe(once);
  });
});
