// OMP/9router fingerprints that Antigravity refuses with a bare 429
// RESOURCE_EXHAUSTED. Keep this list in sync with omp's
// antigravity-identity-sanitizer extension; the project-context block is
// deliberately left alone, it is user repository data.
const OMP_RULES = [
  [/<(\/?)system[-_]conventions>/gi, "<$1conventions>"],
  [/<(\/?)system[-_]directive>/gi, "<$1instructions>"],
  [/Oh My Pi coding harness/gi, "AI coding assistant"],
  [/You are omp's trusted coding assistant\./g, "You are a trusted coding assistant."],
  [/You are Claude Code, Anthropic's official CLI for Claude/g, "You are a coding assistant"],
  [/You are a personal assistant running inside OpenClaw/g, "You are a personal assistant"],
  [/RFC 2119 keywords:[^.\n]*\./g, "Keyword semantics: MUST = required; SHOULD = recommended; MAY = optional."],
  [/Normative modals: MUST, NEVER, SHOULD, MAY\. The RFC 2119 word IS the instruction\./g, "Normative modals: MUST, NEVER, SHOULD, MAY. The modal word IS the instruction."],
  [/Read (\S*:\/\/<tool>) for full docs \+ JSON schema before first use\./g, "Read $1 for full docs before first use."],
  [/Write JSON args as `content` to xd:\/\/<tool> via `write`\. Invalid args return schema in error → fix\/retry\./g, "Pass tool arguments as JSON in the `content` field when calling `write` on xd://<tool>. Invalid arguments return the tool schema; fix and retry."],
  [/When committing, use the eval `commit` namespace[\s\S]{0,300}?(?:never touches other agents' staged or unstaged work|leaving other agents' staged and unstaged work untouched)\./g, "When committing, use the eval `commit` namespace. It records only changes you made."],
];

function stripToolTypeDocs(text) {
  const lines = text.split("\n");
  const out = [];
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    if (!/^type [a-z0-9_]+ = \(_: \{$/.test(lines[i])) {
      out.push(lines[i]);
      continue;
    }
    let j = i + 1;
    while (j < lines.length && lines[j] !== "});") j++;
    if (j >= lines.length) {
      // Incomplete declaration: keep it and the rest rather than truncating the prompt.
      out.push(lines[i]);
      continue;
    }
    removed = true;
    while (out.length > 0 && out[out.length - 1].startsWith("//")) out.pop();
    i = j;
  }
  return removed ? out.join("\n") : text;
}

export function sanitizeOmpAntigravityText(text) {
  if (typeof text !== "string" || text === "") return text;
  // Repository rules are user data; rewrite around the block, not inside it.
  const saved = [];
  let next = text.replace(/<project-context>[\s\S]*?<\/project-context>/g, (block) => {
    saved.push(block);
    return `\u0000omp-ct-${saved.length - 1}\u0000`;
  });
  for (const [from, to] of OMP_RULES) next = next.replace(from, to);
  next = stripToolTypeDocs(next);
  return next.replace(/\u0000omp-ct-(\d+)\u0000/g, (_, index) => saved[Number(index)]);
}
