// The page's lead: an agent pushes a type error, reads the push's failure, fixes it and
// lands it. Scripted timings around the host's real push lines (merge-queue.ts).
// The agent's side of a verified push (the walkthrough's broken port, then the fix).
export const agentChat = [
  { at: 0, who: "you", text: "Add a port setting for the dev server." },
  { at: 500, who: "think", text: "Thinking…" },
  { at: 1000, who: "edit", text: "worker/index.ts", diff: ["+export const port: number = \"8787\""] },
  { at: 1600, who: "tool", text: "$ git push" },
  { at: 3400, who: "tool", tone: "err", text: "✗ push rejected: lint failed" },
  { at: 4000, who: "agent", text: "The push says worker/index.ts(13,14) has a string where a number goes. Fixing it." },
  { at: 4600, who: "edit", text: "worker/index.ts", diff: ["-export const port: number = \"8787\"", "+export const port: number = 8787"] },
  { at: 5200, who: "tool", text: "$ git push" },
  { at: 7000, who: "tool", tone: "ok", text: "✓ main → 9c1d2e4" },
  { at: 7400, who: "agent", text: "Landed. The host ran lint on the push; nothing to poll." },
] as const
export const agentPush = [
  { text: "$ git push", at: 1600 },
  { text: "remote: effect-ci: queued for main: first in line", at: 2000 },
  { text: "remote: effect-ci: checking 4f4e1e6 on main (d6e673d)", at: 2300 },
  { text: "remote: effect-ci: Error [CI_COMMAND_FAILED]: Command failed (1): pnpm lint", at: 3000 },
  { text: "remote: effect-ci: worker/index.ts(13,14): error TS2322: Type 'string' is not assignable to type 'number'.", at: 3100, mark: true },
  { text: "remote: effect-ci: ✗ main was not updated: 4f4e1e6 did not pass", at: 3300 },
  { text: " ! [remote rejected] main -> main (checks failed)", at: 3400 },
  { text: "", at: 5100 },
  { text: "$ git push", at: 5200 },
  { text: "remote: effect-ci: queued for main: first in line", at: 5500 },
  { text: "remote: effect-ci: checking 9c1d2e4 on main (d6e673d)", at: 5800 },
  { text: "remote: effect-ci: ✓ install", at: 6300 },
  { text: "remote: effect-ci: ✓ lint depends on install", at: 6800 },
  { text: "remote: effect-ci: ✓ main 9c1d2e4: checks passed", at: 6900 },
  { text: "remote: effect-ci: ✓ main → 9c1d2e4", at: 7000 },
]
