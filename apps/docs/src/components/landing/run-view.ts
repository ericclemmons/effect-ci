// The waterfall section's one recording: a push whose build fails. Everything in `gap` is
// still to be filled from the recorded run and its page on a host; until then the bars show
// the order only, not a measured time. It is the normal run: the dependency image is ready and
// the lockfile unchanged, so nothing installs. Same data as `ci profile` and the run's page.
export type Bar = { start: number; end: number }
export type Step = { name: string; state: "reused" | "ran" | "failed" | "waits"; why: string; bar?: Bar; calls?: (Bar & { name: string; failed?: boolean })[] }
export const recorded = false
export const gap = "▒▒▒"
export const failure = { at: "src/port.ts:1:14", message: "TS2322: Type 'string' is not assignable to type 'number'." }
export const steps: Step[] = [
  { name: "test", state: "reused", why: "nothing it read changed" },
  { name: "lint", state: "ran", why: "src/port.ts changed", bar: { start: 300, end: 2300 } },
  { name: "build", state: "failed", why: "src/port.ts changed", bar: { start: 300, end: 4300 }, calls: [
    { name: "start machine", start: 300, end: 1100 },
    { name: "pnpm build", start: 1100, end: 4300, failed: true },
  ] },
  { name: "deploy", state: "waits", why: "waits for build" },
]
export const span = 4600
/** What to type next: the command's exact wording is `ci ssh`'s own (failed-check-ssh.md). */
export const next = [
  { cmd: "ci profile", does: "every call, and its time" },
  { cmd: "ci ssh build", does: "look inside the failed check" },
]
