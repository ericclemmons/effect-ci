// The page's lead: an agent pushes a broken change, reads the push's failure, fixes it and
// lands it. The chat and its timing are scripted; the push lines are the host's messages
// (apps/effect-ci/src/merge-queue.ts) around the real vitest failure of the page's example
// app (src/port.ts returning a string).
export const agentChat = [
  { at: 0, who: "you", text: "Add a port setting for the dev server." },
  { at: 500, who: "think", text: "Thinking…" },
  { at: 1000, who: "edit", text: "src/port.ts", diff: ["-export const port: number = 8788", "+export const port = process.env.PORT ?? \"8788\""] },
  { at: 1600, who: "tool", text: "$ git push" },
  { at: 3600, who: "tool", tone: "err", text: "✗ push rejected: test failed" },
  { at: 4200, who: "agent", text: "The push says port is now a string: expected '8788' to be 8788. Fixing it." },
  { at: 4800, who: "edit", text: "src/port.ts", diff: ["-export const port = process.env.PORT ?? \"8788\"", "+export const port = Number(process.env.PORT ?? 8788)"] },
  { at: 5400, who: "tool", text: "$ git push" },
  { at: 7600, who: "tool", tone: "ok", text: "✓ main → 9c1d2e4" },
  { at: 8000, who: "agent", text: "Landed. The push ran lint, test and build; nothing to poll." },
] as const
export const agentPush = [
  { text: "$ git push", at: 1600 },
  { text: "remote: effect-ci: queued for main: first in line", at: 2000 },
  { text: "remote: effect-ci: checking 4f4e1e6 on main (d6e673d)", at: 2300 },
  { text: "remote: effect-ci:  FAIL  src/port.test.ts > port is a number", at: 3100 },
  { text: "remote: effect-ci: AssertionError: expected '8788' to be 8788 // Object.is equality", at: 3150, mark: true },
  { text: "remote: effect-ci: Error [CI_COMMAND_FAILED]: Command failed (1): pnpm test", at: 3300 },
  { text: "remote: effect-ci: ✗ main was not updated: 4f4e1e6 did not pass", at: 3500 },
  { text: " ! [remote rejected] main -> main (checks failed)", at: 3600 },
  { text: "", at: 5300 },
  { text: "$ git push", at: 5400 },
  { text: "remote: effect-ci: queued for main: first in line", at: 5700 },
  { text: "remote: effect-ci: checking 9c1d2e4 on main (d6e673d)", at: 6000 },
  { text: "remote: effect-ci: ✓ install", at: 6400 },
  { text: "remote: effect-ci: ✓ lint depends on install", at: 6900 },
  { text: "remote: effect-ci: ✓ test depends on install", at: 7000 },
  { text: "remote: effect-ci: ✓ build depends on install, lint, test", at: 7300 },
  { text: "remote: effect-ci: ✓ main 9c1d2e4: checks passed", at: 7500 },
  { text: "remote: effect-ci: ✓ main → 9c1d2e4", at: 7600 },
]
