// Event-Driven (Eric, 2026-12-23): ci.ts grows with the story, from the first push to an agent that turns off a broken flag and
// starts on its bug. A scene: the clock, the error rate and the chat are made up. Every version of ci.ts type-checks.
import type { Turn } from "./Chat.astro"
export const at = { push: 0, merge: 4500, deploy: 9000, on: 13500, off: 21000, fix: 27500, again: 39000, weekly: 46500, end: 60000 }
/** The flag's switch, and the alert's and the flag's way to CI. */
export const flag = { on: at.on + 1200, off: 25000, again: at.again + 1200, gone: at.weekly + 9800 } as const
export const alert = at.on + 4200, changed = flag.off + 3000, weekly = at.weekly + 1500
const prompts = { alert: "Investigate the alert and stop the errors", flag: "Fix the bug behind the flag that was turned off", weekly: "Remove flags that have been on and unchanged for 7 days" }
const both = 'Push: ({ branch }) => branch === "main" ? deploy : checks,'
const version = (names: string, events: string[], schedule = "", queue = events.includes("MergeQueue: checks,")) => `import * as CI from "effect-ci"
${names.includes("Effect") ? 'import * as Effect from "effect/Effect"\n' : ""}import { ${names.replace("Effect, ", "")} } from "./ci.steps.ts"
${schedule && `\nexport const schedule = "${schedule}"\n`}
export default CI.on({
${events.map(event => `  ${event}`).join("\n")}
})${queue ? ".pipe(CI.provide(CI.mergeQueue()))" : ""}`
const alerted = `WorkersAlert: agent("${prompts.alert}"),`
const changedFlag = ["FlagChanged: ({ enabled }) => enabled", "  ? Effect.void", `  : agent("${prompts.flag}"),`]
/** ci.ts, from when it looks like this, and the event that is new in it. */
export const versions = [
  { at: at.push, added: "Push", lit: [0, at.merge], code: version("checks", ["Push: checks,"]) },
  { at: at.merge, added: "MergeQueue", lit: [at.merge, at.deploy], code: version("checks", ["Push: checks,", "MergeQueue: checks,"]) },
  { at: at.deploy, added: "Push", lit: [at.deploy, at.on], code: version("checks, deploy", [both, "MergeQueue: checks,"]) },
  { at: at.on, added: "WorkersAlert", lit: [alert, at.off], code: version("agent, checks, deploy", [both, "MergeQueue: checks,", alerted]) },
  { at: at.off, added: "FlagChanged", lit: [changed, at.again], code: version("Effect, agent, checks, deploy", [both, "MergeQueue: checks,", alerted, ...changedFlag]) },
  // Mondays at 09:00 UTC: the host reads the export from main's ci.ts and starts a Schedule event.
  { at: at.weekly, added: "Schedule", lit: [weekly, "end"], code: version("Effect, agent, checks, deploy", [both, "MergeQueue: checks,", alerted, ...changedFlag, `Schedule: agent("${prompts.weekly}"),`], "0 9 * * 1") },
]
export const steps = [
  { at: at.push, title: "Push", text: "Your checks run." },
  { at: at.merge, title: "Merge", text: "They run in the merge queue." },
  { at: at.deploy, title: "Deploy", text: "It lands on `main`." },
  { at: at.on, title: "You Turn On the Flag", text: "The agent gets the alert." },
  { at: at.off, title: "It Turns the Flag Off", text: "The errors stop, without a deploy." },
  { at: at.fix, title: "It Fixes the Bug", text: "The changed flag started it again." },
  { at: at.again, title: "The Flag Goes On Again", text: "The errors stay away." },
  { at: at.weekly, title: "Remove Stale Flags", text: "Once a week, on a schedule." },
]
export const chat: Turn[] = [
  { at: at.push, who: "you", text: "Build the new checkout, behind a flag" },
  { at: at.push + 1200, who: "tool", text: "$ git push origin new-checkout" },
  { at: at.push + 3300, who: "tool", tone: "ok", text: "✓ checks passed" },
  { at: at.merge + 400, who: "tool", text: "$ git push origin main" },
  { at: at.merge + 3300, who: "tool", tone: "ok", text: "✓ checks passed" },
  { at: at.deploy + 3300, who: "tool", tone: "ok", text: "✓ deploy" },
  { at: alert + 300, who: "you", text: prompts.alert },
  { at: alert + 1500, who: "agent", text: "The error rate went over 5% right after the flag `new-checkout` was turned on." },
  { at: at.off + 600, who: "agent", text: "All errors come from the new checkout. I'm turning the flag off." },
  { at: flag.off, who: "tool", tone: "ok", text: "new-checkout: off" },
  { at: flag.off + 1700, who: "agent", text: "The errors have stopped. Visitors have the old checkout again." },
  { at: changed + 300, who: "you", text: prompts.flag },
  { at: changed + 1700, who: "agent", text: "A cart without an address breaks the new checkout." },
  { at: changed + 3300, who: "edit", text: "src/checkout.ts", diff: ["-const { city } = cart.address", '+const city = cart.address?.city ?? "unknown"'] },
  { at: changed + 5200, who: "tool", text: "$ git push origin main" },
  { at: changed + 7000, who: "tool", tone: "ok", text: "✓ checks passed" },
  { at: changed + 8000, who: "agent", text: "The fix is on `main`. You can turn the flag on again." },
  { at: weekly + 300, who: "you", text: prompts.weekly },
  { at: weekly + 1800, who: "agent", text: "`new-checkout` has been on for 10 days." },
  { at: weekly + 3400, who: "edit", text: "src/checkout.ts", diff: ['-export const Checkout = flag("new-checkout") ? NewCheckout : OldCheckout', "+export const Checkout = NewCheckout"] },
  { at: weekly + 5300, who: "tool", text: "$ git push origin main" },
  { at: weekly + 7100, who: "tool", tone: "ok", text: "✓ checks passed" },
  { at: weekly + 8300, who: "agent", text: "The flag and the old checkout are gone from the code." },
]
export const { end } = at

/** The error rate, percent, every 100 ms of the story: near zero with blips, up while the flag is on. The same on every build. */
const smooth = (x: number) => { const n = Math.max(0, Math.min(1, x)); return n * n * (3 - 2 * n) }
const noise = (i: number) => { const n = Math.sin(i * 127.1) * 43758.5453; return n - Math.floor(n) }
export const before = 30000
export const rate = Array.from({ length: (before + end) / 100 + 1 }, (_, i) => {
  const t = i * 100 - before, up = smooth((t - flag.on - 300) / 1900) * (1 - smooth((t - flag.off - 300) / 1700))
  const quiet = .18 + noise(Math.floor(i / 3)) * .22 + (noise(Math.floor(i / 7) + 90) > .86 ? .75 * noise(i) : 0)
  return { t, percent: quiet + up * (7.3 + 1.1 * Math.sin(i / 4) + .8 * noise(i)) }
})
