// The page's lead: an agent is told to push a type error, reads the push's refusal, fixes it
// and lands it. One real run (effect-ci 0.1.303, 2026-12-22): its transcript and its two
// pushes, ec82506 and eb2fc4c. Lines and durations are left out, waiting is shortened.
export const agentChat = [
  { at: 0, who: "you", text: "Create src/port.ts with export const port: number = \"8787\"; commit it and git push. Don't check it first: I want to see main refuse it. Then read why, fix the line, and push again until main moves." },
  { at: 900, who: "edit", text: "src/port.ts", diff: ["+export const port: number = \"8787\";"] },
  { at: 1500, who: "tool", text: "$ git push" },
  { at: 3800, who: "tool", tone: "err", text: "✗ main was not updated" },
  { at: 4500, who: "agent", text: "Refused as expected: build and lint both fail with TS2322 because the string \"8787\" doesn't fit the number annotation. Fixing it to a number." },
  { at: 5300, who: "edit", text: "src/port.ts", diff: ["-export const port: number = \"8787\";", "+export const port: number = 8787;"] },
  { at: 5900, who: "tool", text: "$ git push" },
  { at: 8300, who: "tool", tone: "ok", text: "✓ main → eb2fc4c" },
  { at: 8800, who: "agent", text: "Main has moved to eb2fc4c. It took two pushes." },
] as const
const says = (text: string, at: number, more = {}) => ({ text: text.startsWith("$") || text.startsWith(" ") ? text : `remote: effect-ci: ${text}`, at, ...more })
export const agentPush = [
  says("$ git push", 1500),
  says("checking ec82506 on main (95e9bf7)", 1900),
  says("× build: failed (exit 2), src/ changed", 3000),
  { text: "remote: effect-ci:   src/port.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.", at: 3050, mark: true },
  { text: "remote: effect-ci:   Everything it prints: ci run build", at: 3050 },
  says("× lint: failed (exit 1), src/ changed", 3500),
  says("✗ main was not updated: ec82506 did not pass", 3700),
  says(" ! [remote rejected] main -> main (checks failed)", 3800),
  { text: "", at: 5800 },
  says("$ git push", 5900),
  says("checking eb2fc4c on main (95e9bf7)", 6300),
  says("✓ lint: ran, src/ changed, dependencies ready", 7400),
  says("✓ build: ran, src/ changed, dependencies ready", 7900),
  says("✓ main → eb2fc4c", 8300),
]
