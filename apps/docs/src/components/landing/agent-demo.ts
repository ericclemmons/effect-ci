// The page's lead: one change, from the agent's first check to the yes of its person.
// Up to `main`: the local answer, the failing test and the shape of the host's lines are real output
// (effect-ci 0.1.303, 2026-12-22). From the question on: a new agent's own words and commands, and
// what they printed, first try (effect-ci 0.1.320, 2026-12-23). Its words may be cut, never changed.
// Put together into one story: names, addresses and commit ids are made to match.
import type { Line } from "./lines"
export type Turn = { at: number; who: "you" | "agent" | "ask" | "tool" | "edit"; text: string; diff?: string[]; tone?: "err" | "ok" }
export const agentChat: Turn[] = [
  { at: 0, who: "you", text: "Make the greeting friendlier and ship it." },
  { at: 900, who: "edit", text: "src/greet.ts", diff: ["-  `Hello, ${name}!`", "+  `Hey there, ${name}`"] },
  { at: 1700, who: "tool", text: "$ ci run lint" },
  { at: 2900, who: "tool", tone: "ok", text: "✓ lint" },
  { at: 3500, who: "tool", text: "$ git push" },
  { at: 6100, who: "tool", tone: "err", text: "✗ main was not updated" },
  { at: 6900, who: "agent", text: "The test wants the exclamation mark. Putting it back." },
  { at: 7600, who: "edit", text: "src/greet.ts", diff: ["-  `Hey there, ${name}`", "+  `Hey there, ${name}!`"] },
  { at: 8300, who: "tool", text: "$ git push" },
  { at: 10500, who: "tool", tone: "ok", text: "✓ main → 5d0c9e1" },
  { at: 12000, who: "ask", text: "CI is waiting for your approval. It waits up to 7 days, and the answer is yours to give." },
  { at: 14300, who: "you", text: "Yes" },
  { at: 15100, who: "tool", text: "$ cf workflows instances events send" },
  { at: 16300, who: "tool", text: "$ git push" },
  { at: 17000, who: "tool", tone: "ok", text: "✓ checks passed" },
  { at: 17800, who: "agent", text: "I sent your approval, and the CI run for 5d0c9e1 on main passed." },
]
const send = `cf workflows instances events send approve-thanks-5e0c71a2 --workflow-name my-ci --instance-id my-app-main-1 --body '{"decision":"yes"}'`
const follow = "git push https://my-ci.example.com/git/my-app.git HEAD:refs/effect-ci/follow/main/5d0c9e1"
const says = (text: string, at: number, more = {}): Line => ({ text: text.startsWith("$") || text.startsWith(" !") ? text : `remote: effect-ci: ${text}`, at, ...more })
const json = (text: string): Line => ({ text, at: 2800 })
export const agentTerminal: Line[] = [
  { text: "$ ci run lint", at: 1700 },
  json("{"), json('  "ok": true,'), json('  "steps": [{ "id": "lint", "status": "ran",'),
  json('    "why": { "reason": "inputs-changed", "files": ["src/greet.ts"] } }],'),
  json('  "more": "ci profile r-97088c49 --format=json"'), json("}"),
  { text: "", at: 3400 },
  says("$ git push", 3500),
  says("checking 8a41f27 on main (c36b90d)", 3900),
  says("✓ lint: ran, src/ changed, dependencies ready", 5000),
  says("× test: failed (exit 1), src/ changed", 5500),
  says("   FAIL  src/greet.test.ts > greets by name", 5500),
  says("  AssertionError: expected 'Hey there, Ada' to match /Ada!$/", 5500, { mark: true }),
  says("  Everything it prints: ci run test", 5500),
  says("✗ main was not updated: 8a41f27 did not pass", 6000),
  says(" ! [remote rejected] main -> main (checks failed)", 6100),
  { text: "", at: 8200 },
  says("$ git push", 8300),
  says("checking 5d0c9e1 on main (c36b90d)", 8700),
  says("✓ lint: ran, src/ changed, dependencies ready", 9700),
  says("✓ test: ran, src/ changed, dependencies ready", 10100),
  says("✓ main → 5d0c9e1", 10500),
  says("⏸ Approval requested: Approve CI run?", 11000, { kind: "ask" }),
  says("  Answer: https://dash.cloudflare.com/…", 11000, { kind: "" }),
  says(`🤖 5d0c9e1 is on main. Its run waits up to 7 days for a person: ask them "Approve CI run?", and don't answer for them.`, 11000, { kind: "", mark: true }),
  says(`   Only after their yes (for their no, write "no"): ${send}`, 11000, { kind: "" }),
  says(`   Then see how it ends: ${follow}`, 11000, { kind: "" }),
  { text: "", at: 15000 },
  { text: `$ ${send}`, at: 15100 },
  { text: "", at: 16200 },
  { text: `$ ${follow}`, at: 16300 },
  says("✓ 5d0c9e1 on main: checks passed", 17000),
]
