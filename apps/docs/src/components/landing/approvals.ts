// Human in the Loop: one real push of the walkthrough's app with an approval, `ci push` of 54d58de to its own host (effect-ci
// 0.1.303, 2026-12-22; its events and its terminal's log), up to the yes. That push deployed nothing, so what follows the yes on the
// run's page is a second real run, answered on that page (0.1.359, 2026-12-24): 0.5 s, 1.9 s and 2.3 s after the click. The two
// are never added up, so no total and no duration of deploy is shown. The host's address, the app's name and the person are made up; the
// words are the released ones (packages/cli/README.md#approvals, apps/effect-ci/SELF-HOST.md#set-up-slack).
import type { Line } from "./lines"

export const source = "effect-ci 0.1.303, 54d58de of the walkthrough's app on its own host, 2026-12-22, dependencies unchanged; what follows the yes: 0.1.359, 97fa11e of a throwaway project, 2026-12-24, its deploy only prints a line"
/** Who answers, everywhere. */
export const person = "ada@example.com"
export const run = "https://ci.example.com/runs/artifacts-my-app-54d58de…"
/** The replay (ms): the push is quick, the question waits, one yes, and from there in real time until the run has passed. */
export const at = { queued: 350, lint: 750, build: 1100, landed: 1400, asks: 2400, pointers: 3600, review: 5200, yes: 6200, seen: 6700, no: 7100, done: 8100, passed: 8500, end: 9000 }
/** Main's own run, in its own seconds, as its page shows it (run-view.ts on the recorded events). */
export const took = { lead: 2.5, asked: 11.6, answered: 12.9 }

const remote = (text: string, when: number, t: number | undefined, more = {}): Line => ({ text: `remote: effect-ci: ${text}`, short: text, at: when, ...t === undefined ? {} : { t }, ...more })
export const lines: Line[] = [
  { text: "$ ci push", at: 0, t: 0 },
  remote("checking 54d58de on main (920fa84)", at.queued, 3.2),
  remote("✓ lint: ran, .agents/ci.ts changed, dependencies ready", at.lint, 8.8),
  remote("✓ build: ran, .agents/ci.ts changed, dependencies ready", at.build, 11.5),
  remote("✓ main → 54d58de (0.3 s)", at.landed, 12.5),
  remote("⏸ Approval requested: Ship it?", at.asks, 23.8, { kind: "ask" }),
  remote("  Lint and build passed.", at.asks, undefined, { kind: "" }),
  remote(`  Run: ${run}`, at.asks, undefined, { kind: "" }),
  { text: "Approve? [y/n, Enter to answer later]", at: at.asks, answers: true, press: at.yes },
  { text: "  Approved.", at: at.yes, t: 25.2, kind: "ok", on: "yes" },
  { text: "  Rejected.", at: at.yes, on: "no" },
  remote(`× deploy: rejected by ${person}`, at.no, undefined, { on: "no", kind: "err" }),
]

const step = (name: string, back = "") => `export const ${name} = CI.step("${name}", function* () {
  const workspace = yield* CI.workspace

  ${back}yield* workspace.exec("pnpm ${name}")
})`
export const files = [
  { name: "ci.ts", code: `import * as CI from "effect-ci"
import * as Slack from "effect-ci/slack"
import { checks, deploy } from "./ci.steps.ts"

export default CI.on({
  MergeQueue: checks,
  Push: ({ branch }) => branch === "main" ? deploy : checks,
}).pipe(CI.provide(CI.mergeQueue(), Slack.layer({ channel: "#deploys" })))` },
  { name: "ci.steps.ts", code: `import * as CI from "effect-ci"

${step("lint")}

${step("build", "return ")}

export const checks = CI.all([lint, build])

export const deploy = CI.step("deploy", function* () {
  const [, workspace] = yield* checks

  yield* CI.approval({ title: "Ship it?", summary: "Lint and build passed." })
  yield* CI.env("CLOUDFLARE_API_TOKEN")
  yield* workspace.exec("pnpm exec cf deploy --prebuilt")
})` },
]
