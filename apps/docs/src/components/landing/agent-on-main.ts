// A failed check on `main`, without a merge queue: the commit has landed, an agent gets the failure, the deploy waits for the fix.
// The commands and what they printed are real: src/data/agent-on-main.txt, a local host on 2026-12-25, before the change's release;
// lines left out, none changed but for the seconds at their end. The recording's agent is a small server and its fix a script's, so
// the chat is a scene. Not in real time. The second demo here is the same recording's queues on main and staging.
import recording from "../../data/agent-on-main.txt?raw"
import type { Box } from "./agent-story"
import type { Turn } from "./Chat.astro"
import type { Line } from "./lines"
const chapters = recording.split(/^# (?=\d\. )/m).slice(1)
const missing = (what: string): never => { throw new Error(`src/data/agent-on-main.txt has no ${what}`) }
/** What the command that starts with `run` printed, in the chapter `n`. */
const printed = (n: number, run: string) => {
  const [, output = missing(`"${run}" in ${n}`)] = new RegExp(`^\\$ [^\\n]*${run.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]*\\n([^]*?)^\\(exit`, "m").exec(chapters[n - 1]!) ?? []
  return output.split("\n")
}
const say = (from: string[], part: string, at: number, mark = false): Line => {
  const text = from.find(line => line.includes(part)) ?? missing(`"${part}"`)
  return { text: text.replace(/ \([\d.]+m? ?s\)$/, "").replace(/,$/, "").replace(/ \(https:\S+\)\)$/, ")"), at, mark }
}
const typed = (n: number, command: string, at: number): Line => chapters[n - 1]!.includes(command) ? { text: `$ ${command}`, at } : missing(command)
const red = printed(2, "Drop the comma"), fix = printed(3, "Put the comma back")

export const at = { push: 900, landed: 2300, lint: 3300, failed: 4300, asks: 5000, asked: 6300, red: 7000, reads: 8200, edit: 10000, fix: 11800, fixed: 13000, green: 14400, deployed: 16000, end: 17600 }
export const { end } = at
export const steps = [
  { at: 0, title: "Push to `main`", text: "It lands at once." },
  { at: at.failed - 300, title: "A Check Fails", text: "The deploy doesn't start." },
  { at: at.asks, title: "Your Agent Gets It", text: "With what the check printed." },
  { at: at.fix, title: "The Fix Lands", text: "It passes, so it deploys." },
]
export const terminal: Line[] = [
  typed(2, 'git commit -qam "Drop the comma"', 0), typed(2, "git push -q origin main", at.push),
  say(red, "landing", at.landed - 500), say(red, "✓ main →", at.landed), say(red, "✓ lint", at.lint), say(red, "× test: failed", at.failed), say(red, "actual:", at.failed), say(red, "expected:", at.failed),
  say(red, "✓ ask agent", at.asked), say(red, "main stays at", at.red, true),
  { text: "", at: at.fix - 100 },
  typed(3, 'git commit -qam "Put the comma back"', at.fix - 100), typed(3, "git push -q origin main", at.fix + 200),
  say(fix, "✓ main →", at.fixed), say(fix, "✓ lint", at.green - 300), say(fix, "✓ test", at.green), say(fix, "✓ deploy", at.deployed), say(fix, "checks passed", at.deployed + 200, true),
]
const asked = /^# what the agent got:\n(.+)$/m.exec(chapters[1]!)?.[1] ?? missing("prompt")
const trimmed = (part: string) => say(red, part, 0).text.replace("remote: effect-ci:", "").trim()
export const chat: Turn[] = [
  { at: at.asked, who: "you", text: asked },
  { at: at.asked + 400, who: "tool", tone: "err", text: `test: ${trimmed("greets a person").replace("✖ ", "")}`, more: `${trimmed("actual:")}, ${trimmed("expected:")}` },
  { at: at.reads, who: "agent", text: "The last commit dropped the comma that the test expects." },
  { at: at.edit, who: "edit", text: "src/index.js", diff: ["-export const greet = (name) => `Hello ${name}!`", "+export const greet = (name) => `Hello, ${name}!`"] },
  { at: at.fix + 200, who: "tool", text: "$ git push origin main" },
  { at: at.deployed + 200, who: "tool", tone: "ok", text: "✓ checks passed" },
  { at: at.deployed + 900, who: "agent", text: "The fix is on `main`, and it's deployed." },
]
/** Lint and test, then the agent or the deploy: never both. */
export const boxes: Box[] = [
  { name: "lint", runs: [{ from: at.landed + 200, at: at.lint, until: at.fixed, state: "ran" }, { from: at.fixed + 200, at: at.green - 300, state: "ran" }] },
  { name: "test", runs: [{ from: at.landed + 200, at: at.failed, until: at.fixed, state: "no" }, { from: at.fixed + 200, at: at.green, state: "ran" }] },
  { name: "ask agent", runs: [{ from: at.asks, at: at.asked, until: at.fixed, state: "ran" }] },
  { name: "deploy", runs: [{ from: at.green + 200, at: at.deployed, state: "ran" }] },
]
export const places = [{ at: 0, name: "The push" }, { at: at.fixed, name: "The fix" }]
export const ci = `import * as CI from "effect-ci"
import * as Effect from "effect/Effect"
import { askAgent, checks, deploy } from "./ci.steps.ts"

const main = CI.workflow("main", function* () {
  yield* checks.pipe(Effect.tapError(() => askAgent))
  yield* deploy
})

export default CI.on({
  Push: ({ branch }) => branch === "main" ? main : checks,
})`
const step = (id: string, name: string, command: string, more = "") => `export const ${id} = CI.step("${name}", function* () {
  const workspace = yield* CI.workspace
${more}
  yield* workspace.exec("${command}")
})`
export const files = `import * as CI from "effect-ci"

${step("askAgent", "ask agent", "node scripts/ask-agent.mjs", `  // { run, checks: [{ check, error, lines }] }
  yield* CI.env("EFFECT_CI_FAILURE")
  yield* CI.env("AGENT_URL")
`)}

${step("lint", "lint", "npm run lint")}

${step("test", "test", "npm test")}

export const checks = CI.all([lint, test])

${step("deploy", "deploy", "npm run deploy", `  yield* CI.env("CLOUDFLARE_API_TOKEN")
`)}`
export const source = "Recorded on a local host with effect-ci#1388 at fccd4b1, 2026-12-25, lines left out (src/data/agent-on-main.txt); the chat is a scene, a script made the fix, and the deploy was a stand-in"

/** The same commit pushed to main, which runs every check, and to staging, which only lints. */
const refused = printed(5, "try:main"), taken = printed(5, "try:staging")
export const two = { main: 800, failed: 2600, refused: 3300, staging: 5200, passed: 6700, landed: 7300, end: 8600 }
export const queues: Line[] = [
  typed(5, "git push -q origin try:main", two.main - 800), say(refused, "checking", two.main), say(refused, "✓ lint", two.failed - 600), say(refused, "× test: failed", two.failed), say(refused, "main was not updated", two.refused), say(refused, "! [remote rejected]", two.refused + 100, true),
  { text: "", at: two.staging - 100 },
  typed(5, "git push -q origin try:staging", two.staging), say(taken, "checking", two.staging + 700), say(taken, "✓ lint", two.passed), say(taken, "✓ staging →", two.landed, true),
]
/** The recorded settings, and two more that change nothing for a single push. */
export const queue = `import * as CI from "effect-ci"
import { checks, lint } from "./ci.steps.ts"

const queue = CI.mergeQueue({
  branches: ["main", "staging"],
  concurrency: 1, // Default: 8, each on top of those ahead
  afterFailure: "stop", // Default: check those behind again
})

export default CI.on({
  Push: checks,
  MergeQueue: ({ base }) => base === "main" ? checks : lint,
}).pipe(CI.provide(queue))`
/** One line adds the queue. */
export const oneLine = `import * as CI from "effect-ci"
import { checks } from "./ci.steps.ts"

export default CI.on(["Push", "MergeQueue"], checks)
  .pipe(CI.provide(CI.mergeQueue()))`
