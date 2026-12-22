/**
 * This oracle owns replay of an approval on a local run: whether
 * `approval.request` asks the host again or resolves as previously approved.
 * It checks what each `effect-ci run` stages, asks and prints, in the shape of
 * the staged npm example: `stage` runs one command that writes `stage.json`
 * with a fresh stage ID, and `approve` yields `stage`, reads the ID and asks.
 *
 * ```ts
 * effect-ci run            // → stage ⚡ cached, the same stage ID, and the approval ⚡ previously approved: the host is not asked
 * effect-ci run            // → asks again when stage ran for real, the request changed, or the step's source changed
 * effect-ci run            // → after a refusal: stage ⚡ cached with the same stage ID, and asks again
 * effect-ci run --force    // → stage runs (a new stage ID) and asks again
 * ```
 *
 * Why an approval and not the step? An approval is its own implicit step, a
 * node in the plan between the step that yields it and the work after it.
 * Whole-step replay can't cover `approve`: it runs no command, so it has no
 * traced inputs, and its untracked work (reading `stage.json`, JavaScript, a
 * fetch) must not be skipped. The plausible implementations are both wrong:
 * asking on every run stops an unchanged release at a question already
 * answered (and npm 404s the second `npm stage approve`); remembering the
 * decision without its upstream approves a stage nobody saw.
 *
 * For every sequence of local runs, with edits to the file `stage` reads or a
 * file nothing reads, fresh checkouts, a changed request, a changed source of
 * the step that asks, `--force`, and approvals granted or refused, an approval
 * resolves as previously approved, without asking the host, exactly when the
 * run is not forced, every step yielded before the request replayed in this
 * run, and an earlier run with the same request (title and summary), the same
 * workflow module source and the same upstream steps was approved. Otherwise
 * the host is asked. A second approval in the step has its own identity, and
 * its upstream includes the first. Only an approved decision is remembered: a
 * refusal fails the run and is never replayed, so an unchanged retry replays
 * `stage` with the same stage ID and asks again. The work after an approval is
 * a continuation that stays eligible to run on its own; untracked work there
 * runs whenever the approvals pass. The plan prints `⚡ previously approved`
 * on the approval's own node, never on the asking step's line.
 *
 * The model keeps the inputs and stage ID of stage's last passing run and the
 * approved requests, and predicts which commands and post-approval work run,
 * how many times the host is asked and with which summaries, which stage ID
 * the approval sees, stage's status, the run's conclusion and whether the plan
 * says `⚡ previously approved`. The driver runs real workflows through
 * `CI.runPromise` with the real tracer on a Git checkout in a temporary
 * directory. Every real stage takes a random ID and logs it, and the driver names each by its place in that log.
 *
 * Limits: the shape of the approval's plan node (its id, label and edges)
 * belongs to the Shape A split and is not compared beyond the marker; a stage
 * rejected or expired outside the checkout (on npmjs.com) is not seen, so a
 * replay hands back its stale ID and the registry refuses the approval.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as Effect from "effect/Effect"
import * as fc from "fast-check"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type * as CI from "./index.ts"
import type * as Internal from "./internal.ts"
import type * as Trace from "./trace.ts"

const LAW = "an approval replays exactly when its request is unchanged, it was approved, and every upstream step replayed"

// ---------------------------------------------------------------------------
// Histories: local runs of one workflow, `approve`, which yields `stage`, then of a second
// workflow, `gate`, whose one step only asks: an approval with nothing upstream, so only its own
// key (the workflow's module graph, the keyed variables, the platform) decides it.

/** version: src/version.txt, which stage reads. unrelated: a file nothing reads. */
type Edit = "none" | "version" | "unrelated"
interface Run {
  readonly edit: Edit
  readonly value: 0 | 1 | 2
  /** A fresh checkout: stage.json is gone. */
  readonly fresh: boolean
  /** Which title the request has. */
  readonly title: 0 | 1
  /** Which body approve has: a different source text, the same request. */
  readonly variant: 0 | 1
  /** Whether approve asks a second time, with its own request id, after the first. */
  readonly second: boolean
  /** Which text .agents/helper.ts, imported by the workflow file, has. */
  readonly helper: 0 | 1
  /** CLOUDFLARE_ACCOUNT_ID, or "unknown": a credential set without an account id. */
  readonly account: 0 | 1 | "unknown"
  /** Another platform: the run sees a different process.arch. */
  readonly arch: 0 | 1
  /** Whether gate asks the same request twice. */
  readonly twice: boolean
  readonly force: boolean
  readonly approve: boolean
}
interface ApprovalHistory { readonly runs: ReadonlyArray<Run> }

const run: fc.Arbitrary<Run> = fc.record<Run>({
  edit: fc.constantFrom<Edit>("none", "none", "version", "unrelated"),
  value: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
  fresh: fc.boolean(),
  title: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  variant: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  second: fc.constantFrom(false, false, true),
  helper: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  account: fc.constantFrom<0 | 1 | "unknown">(0, 0, 0, 1, "unknown"),
  arch: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  twice: fc.constantFrom(false, true),
  force: fc.constantFrom(false, false, false, true),
  approve: fc.constantFrom(true, true, false),
})
const approvalHistory: fc.Arbitrary<ApprovalHistory> = fc.record({ runs: fc.array(run, { minLength: 1, maxLength: 4 }) })

// ---------------------------------------------------------------------------
// Model: the rule a user relies on, from the plan alone.

const TITLES = ["Publish?", "Publish to npm?"] as const

interface RunOwed {
  /** The log: `stage` for each real stage command, `after <id>` for the work after the approval. */
  readonly executed: ReadonlyArray<string>
  /** The summary of each request the host was asked. */
  readonly asked: ReadonlyArray<string>
  readonly stage: string
  readonly conclusion: "success" | "failure"
  /** How many plan lines say `⚡ previously approved`. */
  readonly previouslyApproved: number
  /** Whether a step's own line claims the approval (the marker belongs to the approval's node). */
  readonly stepClaims: boolean
  /** The gate workflow: how often the host was asked, and how many approvals replayed. */
  readonly gate: { readonly asked: number; readonly previouslyApproved: number }
  /** How many approvals the checkout remembers after the run: one per approved identity, none for an unknown account. */
  readonly remembered: number
}
interface Owed {
  readonly runs: ReadonlyArray<RunOwed>
  readonly facts: ReadonlyArray<{ readonly stageReplayed: boolean; readonly approvalReplayed: boolean; readonly asked: boolean; readonly gateReplayed: number }>
}

const owed = (h: ApprovalHistory): Owed => {
  const files = { version: 0, unrelated: 0 }
  // Every record is keyed by the workflow key too: the module graph, keyed variables, platform.
  const stageRecords = new Map<string, { readonly version: number; readonly id: string; readonly replaced: boolean }>()
  // What stage.json holds before a run. Git doesn't track it and stage never reads it first, so it may
  // hold what the run left, or be missing as before it. A tracked or read file must be as the run found
  // it (step-replay.oracle.ts).
  let stageFile: string | undefined
  let staged = 0
  // Approved requests: the request, the source of the step that asks, and its upstream stage ID. True once a run
  // it let go on passed: until then nothing says what it ships (Git has no commit here to compare the files with).
  const approved = new Map<string, boolean>()
  const runs: Array<RunOwed> = []
  const facts: Array<Owed["facts"][number]> = []
  for (const r of h.runs) {
    if (r.edit !== "none") files[r.edit] = r.value
    if (r.fresh) stageFile = undefined
    const context = `helper=${r.helper} account=${r.account} arch=${r.arch}`
    // A credential without CLOUDFLARE_ACCOUNT_ID: the account is unknown, so nothing replays or records.
    const known = r.account !== "unknown"
    const stageRecord = stageRecords.get(context)
    const stageReplayed = !r.force && known && stageRecord?.version === files.version &&
      (stageFile === stageRecord.id || (stageFile === undefined && !stageRecord.replaced))
    const executed: Array<string> = []
    let id: string
    if (stageReplayed) id = stageRecord!.id
    else {
      id = `v${files.version}-${++staged}`
      executed.push("stage")
      if (known) stageRecords.set(context, { version: files.version, id, replaced: stageFile !== undefined })
    }
    stageFile = id
    // Each request is its own implicit step: its upstream is stage and every approval before it.
    const requests = [
      { id: "", title: TITLES[r.title], summary: `staged ${id}` },
      ...(r.second ? [{ id: "audit", title: "Audit?", summary: `audit staged ${id}` }] : []),
    ]
    const asked: Array<string> = []
    const requested: Array<string> = []
    let upstreamReplayed = stageReplayed, passes = true, replays = 0, approvalReplayed = false
    for (const [index, request] of requests.entries()) {
      const key = `${request.id} ${request.title} ${request.summary} body=${r.variant} ${context}`
      const replayed = !r.force && known && upstreamReplayed && approved.get(key) === true
      if (index === 0) approvalReplayed = replayed
      if (replayed) {
        replays++
        continue
      }
      upstreamReplayed = false
      asked.push(request.summary)
      if (!r.approve) {
        passes = false
        break
      }
      if (known) approved.set(key, false), requested.push(key)
    }
    if (passes) for (const key of requested) approved.set(key, true)
    // The gate asks "Start?" once or twice: each ask its own approval, the second after the first.
    let gateAsked = 0, gateReplayed = 0, before = true
    for (const ordinal of r.twice ? [1, 2] : [1]) {
      const key = `gate ${ordinal} ${context}`
      if (!r.force && known && before && approved.get(key) === true) {
        gateReplayed++
        continue
      }
      before = false
      gateAsked++
      if (!r.approve) break
      if (known) approved.set(key, true)
    }
    if (passes) executed.push(`after${r.variant ? "2" : ""} ${id}`)
    runs.push({
      executed, asked,
      stage: stageReplayed ? "reused" : "complete",
      conclusion: passes ? "success" : "failure",
      previouslyApproved: passes ? replays : 0,
      stepClaims: false,
      gate: { asked: gateAsked, previouslyApproved: r.approve || gateAsked === 0 ? gateReplayed : 0 },
      remembered: approved.size,
    })
    facts.push({ stageReplayed, approvalReplayed, asked: !approvalReplayed, gateReplayed })
  }
  return { runs, facts }
}

const known = (r: Run) => r.account !== "unknown"

const states = (h: ApprovalHistory, e: Owed): Array<string> => {
  const s = new Set<string>()
  h.runs.forEach((r, i) => {
    const f = e.facts[i]!
    const last = i > 0 ? h.runs[i - 1]! : undefined
    if (f.approvalReplayed) s.add("approval replayed")
    if (f.approvalReplayed && r.fresh) s.add("approval replayed on a fresh checkout")
    if (f.approvalReplayed && r.edit === "unrelated" && i > 0) s.add("approval replayed beside an unrelated edit")
    if (!f.stageReplayed && !r.force && i > 0) s.add("upstream reran, asks")
    if (f.stageReplayed && f.asked && last && !last.approve && e.runs[i - 1]!.conclusion === "failure") s.add("retry after a refusal asks")
    if (f.stageReplayed && f.asked && last && r.title !== last.title) s.add("changed request asks")
    if (f.stageReplayed && f.asked && last && r.variant !== last.variant) s.add("changed source asks")
    if (r.force && i > 0 && e.runs[i - 1]!.conclusion === "success") s.add("forced after a pass asks")
    if (f.asked && !r.approve) s.add("approval refused")
    if (r.second && f.approvalReplayed && e.runs[i]!.asked.length === 1) s.add("first replays, second asks")
    if (r.second && f.approvalReplayed && e.runs[i]!.asked.length === 0) s.add("both approvals replay")
    const gateReplayed = f.gateReplayed > 0
    if (gateReplayed && last && r.helper === last.helper && r.account === last.account && r.arch === last.arch) s.add("gate replayed")
    if (!gateReplayed && !r.force && last && r.helper !== last.helper && e.runs[i - 1]!.gate.asked + e.runs[i - 1]!.gate.previouslyApproved > 0 && last.approve) s.add("gate asks after a helper changed")
    if (!gateReplayed && !r.force && last && r.account !== last.account && known(last) && known(r) && last.approve) s.add("gate asks for another account")
    if (!gateReplayed && !r.force && last && r.arch !== last.arch && last.approve) s.add("gate asks on another platform")
    if (r.account === "unknown" && last?.account === "unknown" && last.approve && !r.force) s.add("unknown account asks again")
    if (r.twice && f.gateReplayed === 1 && e.runs[i]!.gate.asked === 1) s.add("same request twice: first replays, second asks")
    if (r.twice && f.gateReplayed === 2) s.add("same request twice: both replay")
    if (r.second && last?.second && f.stageReplayed && !f.approvalReplayed && r.title !== last.title && r.approve) s.add("a re-asked first approval re-asks the second")
  })
  return [...s]
}

// ---------------------------------------------------------------------------
// Driver: real workflows, the real tracer, a real Git checkout.

/** What the step bodies read. Module-level so each body keeps one source text across runs. */
const lab = {} as { ci: typeof CI; project: string; log: string; title: string; second: boolean; stage: Effect.Effect<CI.Workspace, unknown, never> }

function* stageBody() {
  const workspace = lab.ci.Workspace.local(lab.project)
  // Like `npm stage publish`: every real run gets a new stage ID. A random one: a step that read its own
  // last ID would depend on what it left there, and never be reused.
  return yield* workspace.exec(`n=$(od -An -N8 -tx8 /dev/urandom | tr -d ' ') && echo "v$(cat src/version.txt)-$n" > stage.json && echo "stage $n" >> '${lab.log}'`)
}
function* approveBody() {
  const workspace = yield* lab.stage
  const id = (yield* workspace.readFile("stage.json"))?.trim()
  const approval = yield* lab.ci.Approval
  yield* approval.request({ title: lab.title, summary: `staged ${id}` })
  if (lab.second) yield* approval.request({ id: "audit", title: "Audit?", summary: `audit staged ${id}` })
  // Untracked work after the approvals: it must run whenever the approvals pass.
  yield* Effect.sync(() => writeFileSync(lab.log, `after ${id}\n`, { flag: "a" }))
}
function* approveBodyV2() {
  const workspace = yield* lab.stage
  const id = (yield* workspace.readFile("stage.json"))?.trim()
  const approval = yield* lab.ci.Approval
  yield* approval.request({ title: lab.title, summary: `staged ${id}` })
  if (lab.second) yield* approval.request({ id: "audit", title: "Audit?", summary: `audit staged ${id}` })
  // Untracked work after the approvals: it must run whenever the approvals pass.
  yield* Effect.sync(() => writeFileSync(lab.log, `after2 ${id}\n`, { flag: "a" }))
}

const driver = async (h: ApprovalHistory, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "oracle-approval-replay-"))
  const project = join(root, "project"), log = join(root, "log")
  const approvals = join(project, ".effect-ci/cache/node_modules/approvals")
  const trace = await import("./trace.ts") as typeof Trace
  const arch = Object.getOwnPropertyDescriptor(process, "arch")!
  const saved = { account: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_API_TOKEN }
  try {
    mkdirSync(join(project, "src"), { recursive: true })
    writeFileSync(join(project, "src/version.txt"), "0\n")
    writeFileSync(join(project, "src/unrelated.txt"), "0\n")
    writeFileSync(log, "")
    mkdirSync(join(project, ".agents"))
    const workflowFile = join(project, ".agents/ci.ts")
    writeFileSync(workflowFile, `import { value } from "./helper.ts"\nexport default value\n`)
    const tracer = trace.traceBinary()
    execFileSync("git", ["init", "-q"], { cwd: project })
    const [ci, internal] = await Promise.all([
      import("./index.ts"), import("./internal.ts") as Promise<typeof Internal>,
    ])
    const runs: Array<RunOwed> = []
    for (const r of h.runs) {
      if (r.edit !== "none") writeFileSync(join(project, `src/${r.edit}.txt`), `${r.value}\n`)
      if (r.fresh) rmSync(join(project, "stage.json"), { force: true })
      writeFileSync(join(project, ".agents/helper.ts"), `export const value = ${r.helper}\n`)
      Object.defineProperty(process, "arch", { ...arch, value: r.arch ? "oracle-other" : arch.value })
      if (r.account === "unknown") {
        delete process.env.CLOUDFLARE_ACCOUNT_ID
        process.env.CLOUDFLARE_API_TOKEN = "token"
      } else {
        process.env.CLOUDFLARE_ACCOUNT_ID = `account-${r.account}`
        delete process.env.CLOUDFLARE_API_TOKEN
      }
      const stage = ci.step("stage", stageBody)
      Object.assign(lab, { ci, project, log, title: TITLES[r.title], second: r.second, stage })
      const approve = ci.step("approve", r.variant ? approveBodyV2 : approveBody)
      const effect = ci.workflow("publish", function* () {
        yield* approve
      }).effect.pipe(
        Effect.provideService(internal.TraceBinary, () => tracer),
        Effect.provideService(internal.StepCacheRoot, () => project),
        Effect.provideService(internal.WorkflowModule, () => workflowFile),
        Effect.provideService(internal.ApprovalReplay, internal.localApprovalReplay(project, workflowFile)),
      )
      const before = readFileSync(log, "utf8").split("\n").filter(Boolean).length
      const asked: Array<string> = []
      const statuses: Record<string, string> = {}
      let plan = "", conclusion: RunOwed["conclusion"] = "success"
      try {
        const result = await ci.runPromise(ci.workflow("publish", effect), {
          output: "silent",
          ...(r.force ? { force: true } : {}),
          approval: {
            request: (request: CI.ApprovalRequest) =>
              Effect.sync(() => (asked.push(request.summary ?? ""), { decision: r.approve ? "approved" as const : "rejected" as const })),
          },
          onEvent: event => {
            if (event.type === "step.status") statuses[event.stepId] = event.status
          },
        })
        plan = internal.formatPlan(result.plan)
      } catch {
        conclusion = "failure"
      }
      const logged = readFileSync(log, "utf8").split("\n").filter(Boolean)
      const ids = logged.filter(line => line.startsWith("stage ")).map(line => line.slice(6))
      // The nth real stage's ID as n.
      const named = (text: string) => text.replace(/-([0-9a-f]{16})$/, (_, id: string) => `-${ids.indexOf(id) + 1}`)
      const executed = logged.slice(before).map(line => line.startsWith("stage ") ? "stage" : named(line))
      // The gate workflow: one step that only asks, with nothing upstream.
      const twice = r.twice
      const gateStep = ci.step("gate", function* () {
        const approval = yield* ci.Approval
        yield* approval.request({ title: "Start?", summary: "Nothing upstream." })
        if (twice) yield* approval.request({ title: "Start?", summary: "Nothing upstream." })
      })
      let gateAsked = 0, gatePlan = ""
      try {
        const gate = await ci.runPromise(ci.workflow("gate", ci.workflow("gate", function* () {
          yield* gateStep
        }).effect.pipe(
          Effect.provideService(internal.StepCacheRoot, () => project),
          Effect.provideService(internal.WorkflowModule, () => workflowFile),
          Effect.provideService(internal.ApprovalReplay, internal.localApprovalReplay(project, workflowFile)),
        )), {
          output: "silent",
          ...(r.force ? { force: true } : {}),
          approval: { request: () => Effect.sync(() => (gateAsked++, { decision: r.approve ? "approved" as const : "rejected" as const })) },
        })
        gatePlan = internal.formatPlan(gate.plan)
      } catch {
        // A refusal fails the gate run; the asks counted are what matters.
      }
      runs.push({
        executed, asked: asked.map(named),
        stage: statuses.stage ?? "missing",
        conclusion,
        previouslyApproved: plan.split("\n").filter(line => line.includes("⚡ previously approved")).length,
        stepClaims: plan.split("\n").some(line => /^\S+ (stage|approve)\b.*previously approved/.test(line)),
        gate: { asked: gateAsked, previouslyApproved: gatePlan.split("\n").filter(line => line.includes("⚡ previously approved")).length },
        remembered: existsSync(approvals) ? readdirSync(approvals).length : 0,
      })
    }
    observe("runs", runs)
  } finally {
    Object.defineProperty(process, "arch", arch)
    for (const [name, value] of [["CLOUDFLARE_ACCOUNT_ID", saved.account], ["CLOUDFLARE_API_TOKEN", saved.token]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
}

const R = (o: Partial<Run> = {}): Run =>
  ({ edit: "none", value: 0, fresh: false, title: 0, variant: 0, second: false, helper: 0, account: 0, arch: 0, twice: false, force: false, approve: true, ...o })
const H = (...runs: ReadonlyArray<Partial<Run>>): ApprovalHistory => ({ runs: runs.map(R) })

oracleProperty({
  id: "step-replay/implicit-approval",
  law: {
    statement: "For every sequence of local runs (edits to the file the upstream step reads or a file nothing reads, fresh checkouts, a changed approval request, a changed source of the step that asks, one or two approvals in that step, the same request asked twice, an edited file the workflow imports, a changed CLOUDFLARE_ACCOUNT_ID, a credential without one, another platform, --force, approvals granted or refused), each approval is its own implicit step and resolves as previously approved, without asking the host, exactly when the run is not forced, every step before it (the steps yielded before the request and any earlier approval in the same step) replayed in this run, and an earlier run made the same full request (id, title, summary, and command where supported) with the same workflow module source (the workflow file and every local file it imports, and the asking step's source), the same keyed variables (a credential by its name and CLOUDFLARE_ACCOUNT_ID), the same platform and the same upstream steps, it was approved, a run it let go on passed, and nothing the steps after it read then has changed since; otherwise the host is asked. With a credential set and no CLOUDFLARE_ACCOUNT_ID, no approval replays or is remembered. A step that executed counts as upstream execution even when its commands hit a tool's cache (Vite+). Repeated approvals have distinct identities: one replaying never replays another. Only an approved decision is remembered: a refusal fails the run and never replays, so an unchanged retry replays the upstream step with the same result (the same stage ID) and asks again. The work after an approval is a continuation that stays eligible to run on its own: a replayed approval never replays it, and untracked continuation work runs whenever the approvals pass. The plan prints `⚡ previously approved` on each replayed approval's own node, once per replayed approval, and never on the line of the step that asks.",
    authority: "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-16, via the effect-ci Assistant: \"make the approval implicitly a step, because it'll show up in the graph plan too.\" Every `yield* CI.approval(...)` is its own implicit step and a plan node; its replay key is the approval request, the workflow module source and its upstream steps; if every upstream replayed and the request is unchanged it replays as \"⚡ previously approved\"; if anything upstream ran for real, the request changed, or --force is set, it asks again. Calibrations required: an upstream rerun must re-ask and an unchanged chain must not. Decision, same day: a rejected approval re-asks and its upstream stage replays; a rejection is not a successful result and never replays. Decision, same day: a Vite+ command cache hit does not make an executed step replayed. Decision by Eric, 2026-12-22, via the Manager: a yes counts again only if nothing new would ship; if it isn't certain, ask. Evidence: the staged npm example (effect-ci#623) with real npm 11.21.3, where re-asking an approved stage gets a 404 and re-staging after a refusal gets a 409.",
    limits: "The approval node's shape (id, label, edges) belongs to the Shape A split and is compared only through the `⚡ previously approved` marker and its absence from step lines. Whether traced continuation work replays is the whole-step law's, not this one's. No step after an approval reads a file that a history edits, and the checkout has no commit, so a run that failed is always asked again: packages/cli/src/approval-again.test.ts covers both. `command` is not generated (not supported on this branch). A stage rejected or expired outside the checkout is not seen. Only local runs; one platform's tracer.",
  },
  owns: ["src/step-replay.ts", "src/index.ts#approval"],
  timeout: 600_000,
  histories: {
    arbitrary: approvalHistory,
    runs: 10, fixedSeeds: [20261205],
    states: ["approval replayed", "approval replayed on a fresh checkout", "approval replayed beside an unrelated edit",
      "upstream reran, asks", "retry after a refusal asks", "changed request asks", "changed source asks",
      "forced after a pass asks", "approval refused", "first replays, second asks", "both approvals replay",
      "a re-asked first approval re-asks the second", "gate replayed", "gate asks after a helper changed", "gate asks for another account",
      "gate asks on another platform", "unknown account asks again", "same request twice: first replays, second asks",
      "same request twice: both replay"],
    constructed: [
      { name: "an unchanged chain doesn't ask", enters: ["approval replayed"], build: (): ApprovalHistory => H({}, {}) },
      { name: "a fresh checkout restores the stage ID", enters: ["approval replayed", "approval replayed on a fresh checkout"],
        build: (): ApprovalHistory => H({}, { fresh: true }) },
      { name: "an edit nothing reads", enters: ["approval replayed", "approval replayed beside an unrelated edit"],
        build: (): ApprovalHistory => H({}, { edit: "unrelated", value: 1 }) },
      { name: "an upstream rerun asks", enters: ["upstream reran, asks"], build: (): ApprovalHistory => H({}, { edit: "version", value: 1 }) },
      { name: "a refusal asks again with the same stage ID", enters: ["approval refused", "retry after a refusal asks"],
        build: (): ApprovalHistory => H({ approve: false }, {}) },
      { name: "a refusal after a pass asks again on retry", enters: ["upstream reran, asks", "approval refused", "retry after a refusal asks", "approval replayed"],
        build: (): ApprovalHistory => H({}, { edit: "version", value: 1, approve: false }, {}, {}) },
      { name: "a changed request asks", enters: ["changed request asks"], build: (): ApprovalHistory => H({}, { title: 1 }) },
      { name: "a changed source asks", enters: ["changed source asks"], build: (): ApprovalHistory => H({}, { variant: 1 }) },
      { name: "two approvals replay one by one", enters: ["approval replayed", "first replays, second asks", "both approvals replay"],
        build: (): ApprovalHistory => H({}, { second: true }, { second: true }) },
      { name: "a changed first request asks the second too", enters: ["changed request asks", "a re-asked first approval re-asks the second"],
        build: (): ApprovalHistory => H({ second: true }, { second: true, title: 1 }) },
      { name: "an unchanged gate doesn't ask", enters: ["gate replayed"], build: (): ApprovalHistory => H({}, {}) },
      { name: "an edited helper asks the gate again", enters: ["gate asks after a helper changed"], build: (): ApprovalHistory => H({}, { helper: 1 }) },
      { name: "another account asks the gate again", enters: ["gate asks for another account"], build: (): ApprovalHistory => H({}, { account: 1 }) },
      { name: "another platform asks the gate again", enters: ["gate asks on another platform"], build: (): ApprovalHistory => H({}, { arch: 1 }) },
      { name: "an unknown account never replays", enters: ["unknown account asks again"],
        build: (): ApprovalHistory => H({ account: "unknown" }, { account: "unknown" }) },
      { name: "the same request twice has two identities", enters: ["gate replayed", "same request twice: first replays, second asks", "same request twice: both replay"],
        build: (): ApprovalHistory => H({}, { twice: true }, { twice: true }) },
      { name: "a refused second request asks both again", enters: ["approval refused"], build: (): ApprovalHistory => H({ title: 1 }, { second: true, approve: false }, { title: 1, second: true }) },
      { name: "force asks again", enters: ["forced after a pass asks"], build: (): ApprovalHistory => H({}, { force: true }) },
    ],
  },
  model: h => owed(h),
  reached: (h, _trace, expected) => states(h, expected as Owed),
  driver,
  check: (_h, trace: ReadonlyArray<Observation>, expected) =>
    differs("runs", LAW, trace.find(o => o.checkpoint === "runs")?.value, (expected as Owed).runs) ?? pass,
  calibrations: [
    { name: "asks again for an unchanged chain", law: LAW, history: { constructed: "an unchanged chain doesn't ask" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, asked: [`staged v0-1`], previouslyApproved: 0 } : r) } : o) },
    { name: "replays the approval after an upstream rerun", law: LAW, history: { constructed: "an upstream rerun asks" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, asked: [], previouslyApproved: 1 } : r) } : o) },
    { name: "replays a refused approval", law: LAW, history: { constructed: "a refusal asks again with the same stage ID" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, asked: [], previouslyApproved: 1 } : r) } : o) },
    { name: "re-stages after a refusal", law: LAW, history: { constructed: "a refusal asks again with the same stage ID" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, stage: "complete", executed: ["stage", "after v0-2"], asked: ["staged v0-2"] } : r) } : o) },
    { name: "skips the work after a replayed approval", law: LAW, history: { constructed: "an unchanged chain doesn't ask" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: [] } : r) } : o) },
    { name: "replays the second approval with the first's record", law: LAW, history: { constructed: "two approvals replay one by one" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, asked: [], previouslyApproved: 2 } : r) } : o) },
    { name: "replays the gate after a helper changed", law: LAW, history: { constructed: "an edited helper asks the gate again" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gate: { asked: 0, previouslyApproved: 1 } } : r) } : o) },
    { name: "remembers an approval for an unknown account", law: LAW, history: { constructed: "an unknown account never replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map(r => ({ ...r, remembered: r.remembered + 1 })) } : o) },
    { name: "replays the gate for an unknown account", law: LAW, history: { constructed: "an unknown account never replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gate: { asked: 0, previouslyApproved: 1 } } : r) } : o) },
    { name: "replays a repeated request with the first's record", law: LAW, history: { constructed: "the same request twice has two identities" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gate: { asked: 0, previouslyApproved: 2 } } : r) } : o) },
    { name: "puts the marker on the asking step", law: LAW, history: { constructed: "an unchanged chain doesn't ask" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, stepClaims: true } : r) } : o) },
  ],
})
