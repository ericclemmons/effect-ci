// The page's lead: one change, from the agent's first check to the deploy its person allowed.
// The local answer, the failing test and the shape of the host's lines are real output
// (effect-ci 0.1.303, 2026-12-22), put together into one story until it is recorded in one go.
// The approval's lines are packages/ci/src/internal.ts, approvalEventLines (#1245, #1252). No agent has
// done that half on a host yet: it is `soon`, so only a preview shows it.
import { preview } from "./race"
import type { Line } from "./lines"
export type Turn = { at: number; who: "you" | "agent" | "tool" | "edit" | "card"; text: string; diff?: string[]; tone?: "err" | "ok"; pressed?: number; soon?: boolean }
const now = <T extends { soon?: boolean }>(items: T[]) => items.filter(item => preview || !item.soon)
export const agentChat = now<Turn>([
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
  { at: 11400, who: "agent", text: "It's on main. The deploy needs your yes.", soon: true },
  { at: 12100, who: "card", text: "Ship it?", pressed: 14300, soon: true },
  { at: 15100, who: "tool", text: "$ cf workflows instances events send", soon: true },
  { at: 17200, who: "agent", text: "Deployed.", soon: true },
])
const passOn = `cf workflows instances events send approve-deploy-1f3a9c02 --workflow-name my-host --instance-id artifacts-landed-my-app-5d0c9e1 --body '{"decision":"yes"}'`
/** Typed next to the push, which keeps running and shows the deploy. */
export const agentPassesOn: Line[] = preview ? [{ text: `$ ${passOn}`, at: 15100 }] : []
const says = (text: string, at: number, more = {}) => ({ text: text.startsWith("$") || text.startsWith(" !") ? text : `remote: effect-ci: ${text}`, at, ...more })
const json = (text: string, more = {}) => ({ text, at: 2800, ...more })
export const agentTerminal: Line[] = now([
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
  says("⏸ Approval requested: Ship it?", 11000, { kind: "ask", soon: true }),
  says("  🤖 A person decides: ask them, and don't answer for them. Only after their yes, run:", 11000, { kind: "", mark: true, soon: true }),
  says(`     ${passOn}`, 11000, { kind: "", soon: true }),
  says('     After their no, the same with "no".', 11000, { kind: "", soon: true }),
  says("     Keep this push running in the background: it shows how the run goes on. If it stops, the run still waits, up to 7 days.", 11000, { kind: "", soon: true }),
  says("✓ deploy: ran, it asks for approval each time, dependencies ready", 16600, { soon: true }),
  says("✓ 5d0c9e1 on main: checks passed", 17000, { soon: true }),
])
