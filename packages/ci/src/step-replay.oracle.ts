/**
 * This oracle owns whole-step replay on a local run: whether a step runs or is
 * replayed, checked on what each `effect-ci run` executes, asks and prints. It
 * owns src/step-replay.ts, src/trace.ts and the traced `workspace.exec` path.
 *
 * ```ts
 * effect-ci run            // → Ship it? asks (install ran), then deploy ⚡ cached: no secret, no command, when its traced inputs match its last passing run
 * effect-ci run            // → deploy binds its secret and runs, when a file it read, its body or a keyed variable changed
 * effect-ci run --force    // → every step runs, approval included
 * effect-ci run            // → a step that writes node_modules always runs
 * ```
 *
 * Why replay the whole step? A deploy that passed with `dist/` as it is now
 * already shipped those bytes, so running it again only repeats the work.
 * Per-command replay is the plausible implementation and the wrong one: it
 * replays `cf deploy` but still asks the host for the token. An approval is
 * its own implicit step (approval-replay.oracle.ts owns when it replays), so a
 * step that asks is split there: the work after its last approval is the part
 * that replays whole, decided at its first own operation after the approval.
 *
 * Three parts decide it. The record is what a step's last passing run kept:
 * its body's source, the workflow's module graph (the workflow file and every
 * file it imports, transitively), the keyed variables (`CLOUDFLARE_*`, `VITE_*`,
 * `NODE_ENV`; a credential such as `CLOUDFLARE_API_TOKEN` by its name and the
 * account in `CLOUDFLARE_ACCOUNT_ID`, never its value), and for each command the files it read, the folders it listed,
 * the files it wrote and its output. The gate is the step's first own
 * operation (a command, or a Config it reads; after an approval, the first
 * one after it), reached after
 * the dependencies it yielded before that have run, so the record is compared
 * with the files those dependencies just wrote or restored. A replay restores
 * every written file, prints every command's output in order, returns the
 * recorded value and reports the step as `⚡ cached`.
 *
 * For every sequence of local runs, with edits to files a step reads or does
 * not read, fresh checkouts, an edited step body, an edited helper the workflow
 * imports, a changed keyed variable,
 * `--force`, and approvals granted or refused, a step is replayed exactly when
 * the run is not forced, the step has a record from a passing run with the same
 * body, module graph and keyed variables, every command in it was traced and cached, and every
 * file and folder those commands read is unchanged; otherwise it runs in full.
 * A step that installs into `node_modules` is never recorded, so it always runs;
 * a tool's own cache there (`node_modules/.vite`, `.vite-temp`, `.cache`) is
 * neither an install, an input nor an output. A rotated credential for the same
 * account replays; with a credential set and no `CLOUDFLARE_ACCOUNT_ID`, the
 * account is unknown, so no step replays or records.
 * A changed file in the module graph runs every step, steps that never call it
 * included: the graph is the workflow's, not the step's. A forced run never
 * replays, and records its pass. A refused approval fails the step and keeps
 * its last record.
 *
 * The model keeps, per step, body and keyed variables, the inputs of the last
 * passing run with them, and
 * predicts from the plan alone which steps run, how many approvals and secrets
 * the host is asked for, what each step prints, what `dist/out.txt` holds after
 * the run, each step's final status and its summary line. The driver runs real
 * workflows through `CI.runPromise` with the real tracer on a Git checkout in a
 * temporary directory, and reads an append-only log outside the checkout to see
 * which commands really ran.
 *
 * A step may tolerate a command that fails: a failed command is never cached,
 * so that step runs in full every time.
 *
 * What a step started with is its input, even when the step rewrites it. `format` upper-cases
 * `src/format.txt`, a file Git tracks: its record holds the lower-case text it found, so what it
 * left there never replays it. The next run formats again (it never ran on that text), and the one
 * after replays; putting the first text back replays the first run. A build's own `dist/`, which Git
 * ignores and build doesn't read first, may hold what that run left.
 *
 * The histories give build two commands, the second reading what the first
 * wrote (including a file in a folder it made), an optional file and a folder that may be missing; two steps share one
 * body; the workflow imports a package, a folder index, an absolute path and
 * itself back; and a run may see another platform.
 *
 * Limits: dependencies a step yields after its first own operation are not
 * compared before the decision; package imports (node_modules) are not part of
 * the module graph; changes to a deploy target made outside the checkout are not
 * seen; Vite+ package scripts and remote runners are not generated (they keep
 * their own caches); the tracer is the one built for this platform.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import * as fc from "fast-check"
import { execFileSync } from "node:child_process"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type * as CI from "./index.ts"
import type * as Internal from "./internal.ts"
import type * as Trace from "./trace.ts"

const LAW = "a step replays whole exactly when its traced inputs match its last passing run"

// ---------------------------------------------------------------------------
// Histories: local runs of one workflow: `install`, two steps `check` and `recheck` that share
// one body, `format`, then `deploy`, which yields `build`.

/** a: read by build, check, recheck and (through dist/) deploy. b: only by install. opt: a
 * root file build reads when present. extra: a root folder build lists (0 absent, 1 empty, 2 with
 * a file). decoy: .agents/effect.ts, which the workflow never imports (it imports the package).
 * lock: pnpm-lock.yaml, which stands in for installed dependencies; no step reads one, and check
 * reads only a tool's cache under node_modules. */
/* format: src/format.txt, a tracked file that the step format rewrites. */
type Edit = "none" | "a" | "b" | "opt" | "extra" | "decoy" | "lock" | "format"
interface Run {
  /** `a` is read by build (and, through dist/, by deploy); `b` only by install. */
  readonly edit: Edit
  readonly value: 0 | 1 | 2
  /** Another platform: the run sees a different process.arch. */
  readonly arch: 0 | 1
  /** A fresh checkout: the build output and node_modules are gone. */
  readonly fresh: boolean
  /** Which body deploy has: a different source text. */
  readonly variant: 0 | 1
  /** CLOUDFLARE_ACCOUNT_ID, a keyed variable. */
  readonly env: 0 | 1 | "unset"
  /** CLOUDFLARE_API_TOKEN, the secret deploy reads: a credential, never an input. */
  readonly token: 0 | 1 | "unset"
  /** The values the deploy secrets resolve to: long, under 4 characters, empty, or one the prefix of the other;
   * or long, with CF_API_TOKEN, a plain variable deploy declares, holding the value of the secret. */
  readonly secret: "long" | "short" | "empty" | "prefix" | "alias"
  /** Which text .agents/helper.ts, imported through .agents/util/index.ts, has, or none. */
  readonly helper: 0 | 1 | "missing"
  /** Whether check also runs a command that fails, which its body tolerates. */
  readonly tolerate: boolean
  readonly force: boolean
  readonly approve: boolean
  /** The tracer reports every trace in the run incomplete (its tracking channel ran out of capacity). */
  readonly incomplete: boolean
  /** A new commit lands before the run (an empty one: the working tree stays as it is). */
  readonly commit: boolean
}
interface ReplayHistory {
  readonly runs: ReadonlyArray<Run>
  /** The gated workflow runs in a Git checkout with no commit yet. */
  readonly unborn: boolean
}

const run: fc.Arbitrary<Run> = fc.record<Run>({
  edit: fc.constantFrom<Edit>("none", "none", "a", "b", "opt", "extra", "decoy", "lock", "format"),
  value: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
  arch: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  fresh: fc.boolean(),
  variant: fc.constantFrom<0 | 1>(0, 0, 0, 1),
  env: fc.constantFrom<0 | 1 | "unset">(0, 0, 0, 1, "unset"),
  token: fc.constantFrom<0 | 1 | "unset">(0, 0, 1, "unset"),
  secret: fc.constantFrom<Run["secret"]>("long", "long", "short", "empty", "prefix", "alias"),
  helper: fc.constantFrom<0 | 1 | "missing">(0, 0, 0, 1, "missing"),
  tolerate: fc.constantFrom(false, false, false, true),
  force: fc.constantFrom(false, false, false, true),
  approve: fc.constantFrom(true, true, true, false),
  incomplete: fc.constantFrom(false, false, false, false, true),
  commit: fc.constantFrom(false, false, false, true),
})
const replayHistory: fc.Arbitrary<ReplayHistory> = fc.record({
  runs: fc.array(run, { minLength: 1, maxLength: 4 }),
  unborn: fc.constantFrom(false, false, false, true),
})

// ---------------------------------------------------------------------------
// Model: the rule a user relies on, from the plan alone.

const STEPS = ["install", "check", "recheck", "format", "build", "deploy"] as const
type StepId = typeof STEPS[number]
const content = (value: number) => `a${value}\n`
// Deploy prints the two secrets CI.env bound for it: every run sees them scrubbed, live or
// replayed, whatever their length or overlap. An empty value has nothing to hide. A resolved
// secret that reaches a command another way, here under another name, is scrubbed too.
const printedKeys = (secret: Run["secret"]) =>
  `key=${secret === "empty" ? "" : "[redacted]"}/[redacted] alias=${secret === "alias" ? "[redacted]" : ""}`
const deployOutput = (value: number, variant: number, keys: string) => `${variant ? "v2 " : ""}${content(value)}${keys}\n`
/** What the host resolves `name` to in run `r`. Each token resolves its own values: a rotation changes every value. */
const secretValue = (name: string, r: Run): string => {
  const token = r.token === "unset" ? "u" : r.token
  if (name === "CLOUDFLARE_DEPLOY_TOKEN" && r.secret === "short") return `~${token}`
  if (name === "CLOUDFLARE_DEPLOY_TOKEN" && r.secret === "empty") return ""
  // The first value bound is the start of the second.
  if (name === "CLOUDFLARE_DEPLOY_TOKEN" && r.secret === "prefix") return `pfx-${token}`
  if (name === "CLOUDFLARE_DEPLOY_KEY" && r.secret === "prefix") return `pfx-${token}-key`
  return `${name.toLowerCase()}-value-${r.token}`
}

interface RunOwed {
  readonly executed: ReadonlyArray<string>
  readonly approvals: number
  readonly secrets: number
  readonly statuses: Readonly<Record<StepId, string>>
  readonly output: Readonly<Record<string, string>>
  readonly dist: string | null
  /** src/format.txt after the run. */
  readonly formatted: string
  readonly errors: Readonly<Record<string, string>>
  /** dist/empty, an empty folder build makes, after the run. */
  readonly empty: boolean
  readonly conclusion: "success" | "failure"
  readonly lines: Readonly<Record<string, string>> | null
  /** Each replayed command, in order, as `<command> ⚡ cached` (the log path shown as <log>). */
  readonly replays: ReadonlyArray<string>
  /** Whether node_modules/.vite/stamp exists after the run. */
  readonly stamp: boolean
  /** Secret values resolved so far in the history found in the run's output or anywhere under .effect-ci/cache. */
  readonly leaked: ReadonlyArray<string>
  /**
   * The gated workflow: `fetch` runs no command (checkout only), then `ship` yields it and asks.
   * fetch's status, how often the host was asked, how many plan lines say `⚡ previously approved`,
   * and how many secrets ship resolved after the approval (it runs no command, so it never replays).
   */
  readonly gated: { readonly fetch: string; readonly asked: number; readonly previouslyApproved: number; readonly secrets: number }
  /** Files staged in the checkout's own index after the run: a run never stages. */
  readonly staged: number
  /** Scratch folders effect-ci left in the temporary folder. */
  readonly leftovers: number
  /** How often effect-ci copied the checkout's index to read its tree: once per checkout-only step it keys. */
  readonly copies: number
}
interface Owed { readonly runs: ReadonlyArray<RunOwed>; readonly replayed: ReadonlyArray<ReadonlyArray<StepId>> }

const owed = (h: ReplayHistory): Owed => {
  const files = { a: 0, b: 0, opt: 0, extra: 0, decoy: 0, lock: 0, format: 0 }
  // Whether src/format.txt holds what format wrote. An edit is lower case again.
  let formatted = false
  // node_modules/.vite/stamp, which build writes: a tool's cache, never restored by a replay.
  let stamp = false
  // Per step, body and keyed variable: what the last passing run with them read.
  const record: Record<string, string> = {}
  // What dist/ holds before a run (undefined: nothing), and per build record whether dist/ was there
  // before its run: build may have read or added to what it found, so it counts as an input.
  let dist: number | undefined
  const replaced: Record<string, boolean> = {}
  // What build found in dist/, when it read it. Linux traces the look `rm` and `cp` take at the files there as a
  // read, so they must be as build found them. macOS hides that look, so they must be as build left them.
  const found: Record<string, number | undefined> = {}
  // Per deploy record: the secrets as its run printed them.
  const printed: Record<string, string> = {}
  // The gated workflow: fetch's records (keyed by the checkout too) and the approvals remembered.
  const fetched = new Set<string>(), approvedGates = new Set<string>()
  let commits = 1
  const runs: Array<RunOwed> = []
  const replayed: Array<Array<StepId>> = []
  for (const r of h.runs) {
    if (r.edit !== "none") files[r.edit] = r.value
    if (r.edit === "format") formatted = false
    if (r.commit) commits++
    // What picks a record: the step, its body and the keyed variable.
    // A credential keys by its name and the account it acts for, never its value. Without
    // CLOUDFLARE_ACCOUNT_ID the account is unknown, and no step replays or records.
    const identity = r.token === "unset" ? `account=${r.env}` : r.env === "unset" ? undefined : `account=${r.env} credential=CLOUDFLARE_API_TOKEN`
    // The workflow's module graph is part of every step's key: a changed helper changes them all.
    // So is the platform. The decoy is not in the graph.
    const shared = `${identity} helper=${r.helper} arch=${r.arch}`
    const key: Record<StepId, string> = {
      install: "install", check: `check ${shared} tolerate=${r.tolerate}`, recheck: `recheck ${shared}`, format: `format ${shared}`,
      build: `build ${shared}`, deploy: `deploy ${shared} body=${r.variant}`,
    }
    // The gate: each step's inputs as they are when it reaches its first own operation. Deploy
    // reads dist/out.txt as build just wrote or restored it.
    // Build's second command reads only what its first wrote, besides opt and extra.
    const inputs: Record<StepId, string> = {
      install: `b=${files.b}`, check: `a=${files.a}`, recheck: `a=${files.a}`,
      // What it found, never what it left there.
      format: `format=${files.format} formatted=${formatted}`,
      build: `a=${files.a} opt=${files.opt} extra=${files.extra}`, 
      // A declared plain variable is an input of the step that declares it.
      deploy: `dist=${files.a} alias=${r.secret === "alias"}`,
    }
    // A failed command is never cached, so a step that ran one (and tolerated it) never replays or records.
    const cacheable = (step: StepId) => step !== "install" && !(step === "check" && r.tolerate)
    const replaysWhole = (step: StepId) => cacheable(step) && !r.force && identity !== undefined && record[key[step]] === inputs[step] &&
      // dist/ holds what that run left (and found, if it read it), or nothing, as before it.
      (step !== "build" || (dist === files.a && (found[key.build] ?? files.a) === files.a) || (dist === undefined && !replaced[key.build]))
    const executed: Array<string> = []
    const statuses = {} as Record<StepId, string>
    const output: Record<string, string> = {}
    const errors: Record<string, string> = {}
    let approvals = 0, secrets = 0
    const done: Array<StepId> = []
    if (r.fresh) { stamp = false; dist = undefined }
    const replays: Array<string> = []
    for (const step of STEPS) {
      // Deploy's approval is its own node, upstream of the work after it. Install always runs,
      // so that approval never replays here (see approval-replay.oracle.ts) and is asked every run.
      if (step === "deploy" && (approvals++, !r.approve)) {
        statuses[step] = "failed"
        continue
      } else if (replaysWhole(step)) {
        statuses[step] = "reused"
        done.push(step)
        replays.push(...COMMANDS[step === "deploy" && r.variant ? "deployV2" : step === "recheck" ? "check" : step]("<log>").map(command => `${command} ⚡ cached`))
      } else {
        // The step resolves one and its command two.
        if (step === "deploy") secrets += 3
        executed.push(step === "recheck" ? "check" : step)
        if (step === "check" && r.tolerate) executed.push("failed check")
        statuses[step] = "complete"
        if (step === "build") stamp = true
        // An install writes node_modules: never recorded. Nor is a step whose trace was incomplete.
        // Nor is one whose plain variable holds a secret: not even a hash of it may be stored.
        if (cacheable(step) && identity !== undefined && !r.incomplete && !(step === "deploy" && r.secret === "alias")) {
          record[key[step]] = inputs[step]
          if (step === "build") {
            replaced[key.build] = dist !== undefined
            found[key.build] = process.platform === "darwin" ? undefined : dist
          }
          if (step === "deploy") printed[key[step]] = printedKeys(r.secret)
        }
      }
      if (step === "build") dist = files.a
      if (step === "format") formatted = true
      if (step === "build") output.build = content(files.a)
      if (step === "build") errors.build = content(files.a)
      if (step === "deploy") output.deploy = deployOutput(files.a, r.variant, statuses.deploy === "reused" ? printed[key.deploy]! : printedKeys(r.secret))
    }
    const conclusion = statuses.deploy === "failed" ? "failure" : "success"
    const cached = (step: StepId) => statuses[step] === "reused"
    // A step that runs no command is reused when its key and the checkout match: the commit and
    // the working tree Git would commit (dist/ and node_modules are ignored; Git keeps no empty folder).
    const tree = `a=${files.a} b=${files.b} opt=${files.opt} extra=${files.extra === 2 ? 2 : 0} decoy=${files.decoy} lock=${files.lock} format=${files.format} helper=${r.helper}`
    const fetchKey = `${shared} body=${r.variant} commit=${commits} ${tree}`
    // Without a commit there's no checkout to key: the step runs every time.
    const keyed = identity !== undefined && !h.unborn
    const fetchReused = !r.force && keyed && fetched.has(fetchKey)
    if (!fetchReused && keyed) fetched.add(fetchKey)
    const gateKey = shared
    const gateReplays = !r.force && identity !== undefined && fetchReused && approvedGates.has(gateKey)
    if (!gateReplays && r.approve && identity !== undefined) approvedGates.add(gateKey)
    const gated = { fetch: fetchReused ? "reused" : "complete", asked: gateReplays ? 0 : 1, previouslyApproved: gateReplays ? 1 : 0,
      secrets: gateReplays || r.approve ? 1 : 0 }
    runs.push({
      executed, approvals, secrets, statuses, output,
      dist: content(files.a),
      formatted: `F${files.format}\n`,
      errors,
      empty: true,
      conclusion,
      replays,
      stamp,
      leaked: [],
      gated,
      staged: 0,
      leftovers: 0,
      copies: keyed ? 1 : 0,
      lines: conclusion === "failure" ? null : {
        install: "✓ install",
        build: `✓ build${cached("build") ? " ⚡ cached" : ""}`,
        approval: "✓ Ship it? depends on build after format",
        deploy: `✓ deploy${cached("deploy") ? " ⚡ cached" : ""} if approved`,
      },
    })
    replayed.push(done)
  }
  return { runs, replayed }
}

const states = (h: ReplayHistory, e: Owed): Array<string> => {
  const s = new Set<string>()
  h.runs.forEach((r, i) => {
    const replayed = e.replayed[i]!
    if (replayed.includes("deploy")) s.add("deploy replayed")
    if (replayed.includes("deploy") && r.fresh) s.add("replay after a fresh checkout")
    if (replayed.includes("deploy") && r.edit === "b" && i > 0) s.add("replay beside an unrelated edit")
    if (replayed.includes("build") && !replayed.includes("deploy") && !r.force) s.add("dependency replayed, step runs")
    if (r.force && i > 0 && e.runs[i - 1]!.conclusion === "success") s.add("forced after a pass")
    if (e.runs[i]!.statuses.deploy === "failed") s.add("approval refused")
    if (replayed.includes("deploy") && i > 0 && e.runs[i - 1]!.statuses.deploy === "failed") s.add("replay after a refusal")
    if (i > 0 && r.variant !== h.runs[i - 1]!.variant) s.add("body changed")
    if (i > 0 && r.env !== h.runs[i - 1]!.env) s.add("keyed variable changed")
    if (i > 0 && r.helper !== h.runs[i - 1]!.helper && !r.force) s.add("helper changed")
    if (replayed.includes("deploy") && i > 0 && r.token !== h.runs[i - 1]!.token) s.add("replay after a rotated token")
    if (i > 0 && r.env === "unset" && r.token !== "unset" && !r.force && e.runs[i - 1]!.conclusion === "success") s.add("unknown account runs")
    if (replayed.includes("deploy") && r.token === "unset") s.add("replay without a credential")
    const deployed = e.runs[i]!.statuses.deploy === "complete"
    if (deployed && r.secret === "short") s.add("a short secret printed")
    if (deployed && r.secret === "empty") s.add("an empty secret printed")
    if (deployed && r.secret === "prefix") s.add("one secret the start of another printed")
    if (deployed && r.secret === "alias") s.add("a resolved secret printed under another name")
    const last = i > 0 ? h.runs[i - 1]! : undefined
    if (last && r.arch !== last.arch && !r.force) s.add("platform changed")
    if (last && r.helper !== last.helper && (r.helper === "missing" || last.helper === "missing") && !r.force) s.add("helper removed or restored")
    if (replayed.includes("build") && r.edit === "decoy") s.add("replay beside an unimported file")
    if (i > 0 && !r.force && r.edit === "opt" && !replayed.includes("build")) s.add("optional file changed")
    if (i > 0 && !r.force && r.edit === "extra" && !replayed.includes("build")) s.add("listed folder changed")
    if (replayed.includes("build") && r.fresh) s.add("build replayed on a fresh checkout")
    if (replayed.includes("deploy") && !replayed.includes("build") && r.fresh) s.add("build recorded over a dist runs on a fresh checkout")
    if (!r.force && last && !replayed.includes("format") && r.edit !== "format" && e.runs[i - 1]!.statuses.format === "complete") s.add("a step runs on what it left in a tracked file")
    if (replayed.includes("format") && r.edit === "format") s.add("a rewritten file put back replays")
    if (replayed.includes("format") && r.edit !== "format") s.add("a rewrite that changed nothing replays")
    if (r.tolerate && last?.tolerate && !r.force && e.runs[i - 1]!.conclusion === "success") s.add("tolerated failure runs again")
    if (r.incomplete && !r.force && e.runs[i + 1] && h.runs[i + 1]!.edit === "none" && !h.runs[i + 1]!.force && e.replayed[i]!.length === 0 && e.replayed[i + 1]!.length === 0) s.add("an incomplete trace never records")
    if (r.incomplete && e.replayed[i]!.includes("deploy")) s.add("an incomplete run still replays")
    const gated = e.runs[i]!.gated, lastGated = i > 0 ? e.runs[i - 1]!.gated : undefined
    if (gated.previouslyApproved) s.add("approval after a checkout-only step replays")
    if (h.unborn && i > 0 && !r.force && h.runs[i - 1]!.approve && r.env === h.runs[i - 1]!.env) s.add("a checkout with no commit never reuses")
    if (last && r.commit && !r.force && lastGated?.fetch && gated.fetch === "complete" && h.runs[i - 1]!.approve) s.add("a new commit runs a checkout-only step")
    if (last && !r.force && r.variant !== last.variant && gated.fetch === "complete") s.add("a changed checkout-only step runs")
    if (last && !r.force && r.env !== last.env && gated.fetch === "complete") s.add("another account runs a checkout-only step")
    if (replayed.includes("check") && r.edit === "lock" && h.runs.slice(0, i).some(run => run.edit === "lock" && run.value)) s.add("lockfile edited beside a tool cache read")
  })
  return [...s]
}

// ---------------------------------------------------------------------------
// Driver: real workflows, the real tracer, a real Git checkout.

/** Each step's commands, in order, for a log at `log`. */
const COMMANDS = {
  install: (log: string) => [`mkdir -p node_modules/pkg && cp src/b.txt node_modules/pkg/b.txt && echo install >> '${log}'`],
  // Like Vite, it also writes its own cache under node_modules: not an install. It makes two
  // folders, one left empty, and a temporary file it deletes. No macOS system program such as tar:
  // the tracer can't see what one reads, so its step always runs there. The second command reads what the first wrote, an optional
  // file, and lists a folder that may be missing.
  build: (log: string) => [
    `rm -rf dist/empty dist/gen dist/pkg && mkdir -p dist/empty dist/gen dist/pkg node_modules/.vite && cat src/a.txt | tee dist/out.txt && cp dist/out.txt dist/gen/x && cp src/a.txt dist/pkg/a.txt && echo tmp > dist/tmp && rm dist/tmp && echo $$ > node_modules/.vite/stamp && echo build >> '${log}'`,
    `cat dist/out.txt >&2 && ls dist/gen > /dev/null && cat dist/gen/x dist/pkg/a.txt > /dev/null && (cat opt.txt > /dev/null 2>&1 || true) && (ls extra > /dev/null 2>&1 || true)`,
  ],
  // It also reads the tool cache build wrote, when there is one: not an input.
  check: (log: string) => [`cat src/a.txt > /dev/null && (cat node_modules/.vite/stamp > /dev/null 2>&1 || true) && echo check >> '${log}'`],
  failing: (log: string) => [`echo failed check >> '${log}' && false`],
  format: (log: string) => [`text=$(cat src/format.txt) && echo "$text" | tr f F > src/format.txt && echo format >> '${log}'`],
  deploy: (log: string) => [`cat dist/pkg/a.txt > /dev/null && cat dist/out.txt && echo "key=$CLOUDFLARE_DEPLOY_TOKEN/$CLOUDFLARE_DEPLOY_KEY alias=$CF_API_TOKEN" && echo deploy >> '${log}'`],
  deployV2: (log: string) => [`cat dist/pkg/a.txt > /dev/null && printf 'v2 ' && cat dist/out.txt && echo "key=$CLOUDFLARE_DEPLOY_TOKEN/$CLOUDFLARE_DEPLOY_KEY alias=$CF_API_TOKEN" && echo deploy >> '${log}'`],
}

/** What the step bodies read. Module-level so each body keeps one source text across runs. */
const lab = {} as { ci: typeof CI; project: string; gatedProject: string; log: string; build: Effect.Effect<CI.Workspace, unknown, never>; fetch: Effect.Effect<CI.Workspace, unknown, never> }

function* installBody() {
  const workspace = lab.ci.Workspace.local(lab.project)
  const [install] = COMMANDS.install(lab.log)
  yield* workspace.exec(install!)
}
function* buildBody() {
  const workspace = lab.ci.Workspace.local(lab.project)
  const [build, read] = COMMANDS.build(lab.log)
  yield* workspace.exec(build!)
  return yield* workspace.exec(read!)
}
function* checkBody() {
  const workspace = lab.ci.Workspace.local(lab.project)
  const [check] = COMMANDS.check(lab.log)
  yield* workspace.exec(check!)
}
function* formatBody() {
  const workspace = lab.ci.Workspace.local(lab.project)
  const [format] = COMMANDS.format(lab.log)
  yield* workspace.exec(format!)
}
function* checkBodyTolerant() {
  const workspace = lab.ci.Workspace.local(lab.project)
  const [check] = COMMANDS.check(lab.log)
  const [failing] = COMMANDS.failing(lab.log)
  yield* workspace.exec(check!)
  // A check that fails and is tolerated: it was never cached, so it must run every time.
  yield* workspace.exec(failing!).pipe(Effect.ignore)
}
const deployVariables = {
  CLOUDFLARE_DEPLOY_TOKEN: Config.Redacted("CLOUDFLARE_DEPLOY_TOKEN"),
  CLOUDFLARE_DEPLOY_KEY: Config.Redacted("CLOUDFLARE_DEPLOY_KEY"),
  CF_API_TOKEN: Config.String("CF_API_TOKEN").pipe(Config.option),
}
function* deployBody() {
  const output = yield* lab.build
  const approval = yield* lab.ci.Approval
  yield* approval.request({ title: "Ship it?", summary: "Build passed." })
  // The walkthrough's shape: a Config for the token cf reads, CI.env for a bound one.
  yield* Config.Redacted("CLOUDFLARE_API_TOKEN")
  const [deploy] = COMMANDS.deploy(lab.log)
  return yield* output.exec(deploy!).pipe(lab.ci.env(deployVariables))
}
function* deployBodyV2() {
  const output = yield* lab.build
  const approval = yield* lab.ci.Approval
  yield* approval.request({ title: "Ship it?", summary: "Build passed." })
  // The walkthrough's shape: a Config for the token cf reads, CI.env for a bound one.
  yield* Config.Redacted("CLOUDFLARE_API_TOKEN")
  const [deploy] = COMMANDS.deployV2(lab.log)
  return yield* output.exec(deploy!).pipe(lab.ci.env(deployVariables))
}

// The gated workflow: a step that runs no command, and an approval after it.
function* fetchBody() {
  return lab.ci.Workspace.local(lab.gatedProject)
}
function* fetchBodyV2() {
  const workspace = lab.ci.Workspace.local(lab.gatedProject)
  return workspace
}
function* shipGatedBody() {
  const workspace = yield* lab.fetch
  const approval = yield* lab.ci.Approval
  yield* approval.request({ title: "Ship gated?", summary: "Fetched." })
  yield* Config.Redacted("CLOUDFLARE_DEPLOY_TOKEN")
  return workspace
}

/** A run whose command callback throws never settles: it fails, instead of waiting forever. */
const settled = <A>(run: Promise<A>) => new Promise<A>((resolve, reject) => {
  process.once("uncaughtException", reject)
  run.then(resolve, reject).finally(() => process.off("uncaughtException", reject))
})

const driver = async (h: ReplayHistory, observe: (checkpoint: string, value: unknown) => void) => {
  const root = mkdtempSync(join(tmpdir(), "oracle-step-replay-"))
  const project = join(root, "project"), log = join(root, "log")
  const saved = process.env.CLOUDFLARE_ACCOUNT_ID, savedToken = process.env.CLOUDFLARE_API_TOKEN, savedAlias = process.env.CF_API_TOKEN
  const savedTmp = process.env.TMPDIR
  const copyFile = fs.copyFileSync
  let copies = 0
  // Every secret value the history's runs resolved.
  const resolved = new Set<string>()
  const arch = Object.getOwnPropertyDescriptor(process, "arch")!
  const trace = await import("./trace.ts") as typeof Trace
  try {
    mkdirSync(join(project, "src"), { recursive: true })
    writeFileSync(join(project, "src/a.txt"), content(0))
    writeFileSync(join(project, "src/b.txt"), "b0\n")
    writeFileSync(join(project, "src/format.txt"), "f0\n")
    writeFileSync(log, "")
    // The workflow file the CLI would load, and a helper it imports.
    mkdirSync(join(project, ".agents"))
    const workflowFile = join(project, ".agents/ci.ts")
    // It imports a package (never followed), a folder by its index, which imports the helper by its
    // absolute path and the workflow file back (a cycle).
    writeFileSync(workflowFile, `import * as Effect from "effect"\nimport { value } from "./util"\nexport default [Effect, value]\n`)
    mkdirSync(join(project, ".agents/util"))
    writeFileSync(join(project, ".agents/util/index.ts"),
      `import { value } from "${join(project, ".agents/helper.ts")}"\nimport "../ci.ts"\nexport { value }\n`)
    const real = trace.traceBinary()!
    // The real tracer, then its run file marked incomplete, the way it reports a full tracking channel.
    const incomplete = join(root, "incomplete-tracer")
    writeFileSync(incomplete, `#!/bin/sh\n'${real}' "$@"\nstatus=$?\nperl -pi -e 's/"incomplete":null/"incomplete":"the tracking channel ran out of capacity"/' "$1"\nexit $status\n`)
    chmodSync(incomplete, 0o755)
    execFileSync("git", ["init", "-q"], { cwd: project })
    // Fixed dates: a commit's id must not follow the clock.
    const git = (...args: Array<string>) => execFileSync("git", ["-c", "user.email=oracle@example.com", "-c", "user.name=oracle", ...args],
      { cwd: project, env: { ...process.env, GIT_AUTHOR_DATE: "2026-12-18T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-18T00:00:00Z" } })
    // Build output and installs stay out of Git, as in a real checkout.
    writeFileSync(join(project, ".gitignore"), "dist/\nnode_modules/\n")
    git("add", "-A")
    git("commit", "-qm", "initial")
    // The gated workflow's checkout: this one, or a repository with no commit yet.
    const gatedProject = h.unborn ? join(root, "unborn") : project
    if (h.unborn) {
      mkdirSync(gatedProject)
      writeFileSync(join(gatedProject, "file.txt"), "f\n")
      execFileSync("git", ["init", "-q"], { cwd: gatedProject })
    }
    lab.gatedProject = gatedProject
    // A temporary folder of its own, to see what effect-ci leaves there; and a count of its index copies.
    const scratch = join(root, "tmp")
    mkdirSync(scratch)
    process.env.TMPDIR = scratch
    fs.copyFileSync = function (this: unknown, source: fs.PathLike, ...rest: Array<any>) {
      if (String(source).endsWith("/.git/index")) copies++
      return Reflect.apply(copyFile, this, [source, ...rest])
    } as typeof fs.copyFileSync
    syncBuiltinESMExports()
    const [ci, internal] = await Promise.all([
      import("./index.ts"), import("./internal.ts") as Promise<typeof Internal & { StepCacheRoot?: typeof Internal.TraceBinary; WorkflowModule?: typeof Internal.TraceBinary }>,
    ])
    const runs: Array<unknown> = []
    let commits = 1
    for (const r of h.runs) {
      if (r.edit === "a") writeFileSync(join(project, "src/a.txt"), content(r.value))
      if (r.edit === "b") writeFileSync(join(project, "src/b.txt"), `b${r.value}\n`)
      if (r.edit === "format") writeFileSync(join(project, "src/format.txt"), `f${r.value}\n`)
      if (r.commit) git("commit", "-q", "--allow-empty", "-m", `commit ${++commits}`)
      const optional = (path: string, text: string | undefined) => text === undefined ? rmSync(path, { force: true }) : writeFileSync(path, text)
      if (r.edit === "opt") optional(join(project, "opt.txt"), r.value ? `o${r.value}\n` : undefined)
      if (r.edit === "decoy") optional(join(project, ".agents/effect.ts"), r.value ? `export const decoy = ${r.value}\n` : undefined)
      if (r.edit === "lock") optional(join(project, "pnpm-lock.yaml"), r.value ? `lockfileVersion: '${r.value}'\n` : undefined)
      if (r.edit === "extra") {
        rmSync(join(project, "extra"), { recursive: true, force: true })
        if (r.value) mkdirSync(join(project, "extra"))
        if (r.value === 2) writeFileSync(join(project, "extra/f"), "f\n")
      }
      optional(join(project, ".agents/helper.ts"), r.helper === "missing" ? undefined : `export const value = ${r.helper}\n`)
      Object.defineProperty(process, "arch", { ...arch, value: r.arch ? "oracle-other" : arch.value })
      if (r.fresh) for (const path of ["dist", "node_modules"]) rmSync(join(project, path), { recursive: true, force: true })
      if (r.env === "unset") delete process.env.CLOUDFLARE_ACCOUNT_ID
      else process.env.CLOUDFLARE_ACCOUNT_ID = `account-${r.env}`
      if (r.token === "unset") delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = `token-${r.token}`
      if (r.secret === "alias") process.env.CF_API_TOKEN = secretValue("CLOUDFLARE_API_TOKEN", r)
      else delete process.env.CF_API_TOKEN
      const build = ci.step("build", buildBody)
      Object.assign(lab, { ci, project, log, build })
      const install = ci.step("install", installBody)
      const check = ci.step("check", r.tolerate ? checkBodyTolerant : checkBody)
      const recheck = ci.step("recheck", checkBody)
      const format = ci.step("format", formatBody)
      const deploy = ci.step("deploy", r.variant ? deployBodyV2 : deployBody)
      let effect = ci.workflow("ship", function* () {
        yield* install
        yield* check
        yield* recheck
        yield* format
        return yield* deploy
      }).effect.pipe(
        Effect.provideService(internal.TraceBinary, () => r.incomplete ? incomplete : real),
        Effect.provide(Logger.layer([Logger.make(options => {
          const parts = Array.isArray(options.message) ? options.message : [options.message]
          const message = parts.map(String).join(" ")
          if (message.endsWith(" ⚡ cached")) replays.push(message.split(log).join("<log>"))
        })])))
      if (internal.StepCacheRoot) effect = effect.pipe(Effect.provideService(internal.StepCacheRoot, () => project))
      if (internal.WorkflowModule) effect = effect.pipe(Effect.provideService(internal.WorkflowModule, () => workflowFile))
      const before = readFileSync(log, "utf8").split("\n").filter(Boolean).length
      copies = 0
      let approvals = 0, secrets = 0
      const replays: Array<string> = []
      const statuses: Record<string, string> = {}, output: Record<string, string> = {}, errors: Record<string, string> = {}
      let lines: Record<string, string> | null = null, conclusion = "success"
      try {
        const result = await settled(ci.runPromise(ci.workflow("ship", effect), {
          output: "silent",
          ...(r.force ? { force: true } : {}),
          approval: { request: () => Effect.sync(() => (approvals++, { decision: r.approve ? "approved" as const : "rejected" as const })) },
          secrets: {
            allowEnv: ["CLOUDFLARE_DEPLOY_TOKEN", "CLOUDFLARE_DEPLOY_KEY"],
            resolve: name => Effect.sync(() => {
              secrets++
              const value = secretValue(name, r)
              resolved.add(value)
              return Redacted.make(value)
            }),
          },
          onEvent: event => {
            if (event.type === "step.status") statuses[event.stepId] = event.status
            if (event.type === "step.output" && event.stream === "stdout") output[event.stepId] = (output[event.stepId] ?? "") + event.text
            if (event.type === "step.output" && event.stream === "stderr") errors[event.stepId] = (errors[event.stepId] ?? "") + event.text
          },
        }))
        lines = {}
        for (const line of internal.formatPlan(result.plan).split("\n")) {
          const step = /^\S+ (install|build|deploy)\b/.exec(line)?.[1]
          if (step) lines[step] = line
          if (line.includes("Ship it?")) lines.approval = line
        }
      } catch {
        conclusion = "failure"
      }
      const executed = readFileSync(log, "utf8").split("\n").filter(Boolean).slice(before)
      const dist = existsSync(join(project, "dist/out.txt")) ? readFileSync(join(project, "dist/out.txt"), "utf8") : null
      const formatted = readFileSync(join(project, "src/format.txt"), "utf8")
      const empty = existsSync(join(project, "dist/empty"))
      const stamp = existsSync(join(project, "node_modules/.vite/stamp"))
      const fetch = ci.step("fetch", r.variant ? fetchBodyV2 : fetchBody)
      Object.assign(lab, { fetch })
      const ship = ci.step("ship", shipGatedBody)
      let gatedEffect = ci.workflow("gated", function* () {
        return yield* ship
      }).effect.pipe(
        Effect.provideService(internal.TraceBinary, () => r.incomplete ? incomplete : real),
        // The CLI's approval replay, as a local run has it.
        Effect.provideService(internal.ApprovalReplay, internal.localApprovalReplay(project, workflowFile)))
      if (internal.StepCacheRoot) gatedEffect = gatedEffect.pipe(Effect.provideService(internal.StepCacheRoot, () => gatedProject))
      if (internal.WorkflowModule) gatedEffect = gatedEffect.pipe(Effect.provideService(internal.WorkflowModule, () => workflowFile))
      let asked = 0, gatedPlan = "", gatedSecrets = 0
      const gatedStatuses: Record<string, string> = {}
      try {
        const gatedResult = await settled(ci.runPromise(ci.workflow("gated", gatedEffect), {
          output: "silent",
          ...(r.force ? { force: true } : {}),
          approval: { request: () => Effect.sync(() => (asked++, { decision: r.approve ? "approved" as const : "rejected" as const })) },
          secrets: { allowEnv: ["CLOUDFLARE_DEPLOY_TOKEN"], resolve: () => Effect.sync(() => (gatedSecrets++, Redacted.make("token"))) },
          onEvent: event => {
            if (event.type === "step.status") gatedStatuses[event.stepId] = event.status
          },
        }))
        gatedPlan = internal.formatPlan(gatedResult.plan)
      } catch {
        // A refusal fails the gated run; what it asked is what matters.
      }
      const gated = { fetch: gatedStatuses.fetch ?? "missing", asked, previouslyApproved: gatedPlan.split("\n").filter(line => line.includes("⚡ previously approved")).length, secrets: gatedSecrets }
      const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: project, encoding: "utf8" }).split("\n").filter(Boolean).length
      const leftovers = readdirSync(scratch).filter(name => name.startsWith("effect-ci-tree-")).length
      const cached = (directory: string): Array<string> => !existsSync(directory) ? [] : readdirSync(directory, { withFileTypes: true })
        .flatMap(entry => entry.isDirectory() ? cached(join(directory, entry.name)) : [readFileSync(join(directory, entry.name), "utf8")])
      const seen = [...Object.values(output), ...Object.values(errors), ...cached(join(project, ".effect-ci/cache"))].join("\n")
      // An empty value has nothing to leak.
      const leaked = [...resolved].filter(value => value && seen.includes(value)).sort()
      runs.push({ executed, approvals, secrets, statuses, output, dist, formatted, errors, empty, conclusion, lines, replays, stamp, leaked, gated, staged, leftovers, copies })
    }
    observe("runs", runs)
  } finally {
    Object.defineProperty(process, "arch", arch)
    fs.copyFileSync = copyFile
    syncBuiltinESMExports()
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    if (saved === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID
    else process.env.CLOUDFLARE_ACCOUNT_ID = saved
    if (savedToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN
    else process.env.CLOUDFLARE_API_TOKEN = savedToken
    if (savedAlias === undefined) delete process.env.CF_API_TOKEN
    else process.env.CF_API_TOKEN = savedAlias
    rmSync(root, { recursive: true, force: true })
  }
}

const R = (o: Partial<Run> = {}): Run =>
  ({ edit: "none", value: 0, arch: 0, fresh: false, variant: 0, env: 0, token: 0, secret: "long", helper: 0, tolerate: false, force: false, approve: true, incomplete: false, commit: false, ...o })
const H = (...runs: ReadonlyArray<Partial<Run>>): ReplayHistory => ({ runs: runs.map(R), unborn: false })

oracleProperty({
  id: "step-replay/whole-step",
  law: {
    statement: "For every sequence of local runs (edits to files a step reads or does not read, fresh checkouts, an edited step body, an edited file the workflow imports, a changed CLOUDFLARE_*/VITE_*/NODE_ENV variable, a credential (a CLOUDFLARE_* name ending in TOKEN, SECRET, PASSWORD or KEY) set, unset or rotated, CLOUDFLARE_ACCOUNT_ID set, changed or unset, --force, approvals granted or refused, a tracer that reports a run's traces incomplete), a step is replayed exactly when the run is not forced, the step has a record from a passing run with the same body source, workflow module graph (the workflow file and every local file it imports, transitively) and keyed variables (a credential counts by its name and CLOUDFLARE_ACCOUNT_ID, never its value; with a credential set and no CLOUDFLARE_ACCOUNT_ID the account is unknown and no step replays or records), every command in it was traced and cached (a trace the tracer reports incomplete is not cached), every file and folder those commands read is unchanged and every file they wrote is as the run found it when it was there first and Git tracks it or the command also read it, and otherwise holds what that run left there (or is missing, and was missing before that run) when the step reaches its first own operation (after the dependencies it yielded before that); a replayed step runs none of its commands, resolves no secret for CI.env, restores the files its commands wrote, prints their recorded output, returns its recorded value and is reported as `⚡ cached`. A step that asks for an approval is never replayed whole across it: the approval is its own implicit step (see step-replay/implicit-approval), and only the work after the step's last approval replays, by these rules, decided at its first own operation after the approval and reported on the step's own line as `⚡ cached`. Otherwise it runs in full; a changed file in the module graph runs every step, those that never use it included. A forced run never replays and records its pass. A step that installs into node_modules always runs; a tool's own cache there (node_modules/.vite, .vite-temp, .cache) is not an install, an input or an output. A plain variable a step declares is an input of that step: a changed, set or unset value runs it again; a step whose declared plain variable holds a value it also resolved as a secret is never recorded. A refused approval fails the step and keeps its last record. A secret value a step read (Config.Redacted) never appears in its output, even when a command gets it another way (such as an ordinary variable holding the same value), live or replayed, even after the secret was rotated, and never in anything stored under .effect-ci/cache; each value CI.env bound is replaced whole by [redacted], whatever its length, even when it starts another bound value, and an empty value prints as nothing. A step that performs no own operation (no command, and no Config read) and asks for no approval, such as a checkout-only step, is reused, and reported as such, exactly when the run is not forced and an earlier passing run of it had the same body source, workflow module graph, keyed variables and platform, the same checked-out commit and the same working tree (the files Git would commit), read without staging anything in the checkout or leaving files behind; a checkout with no commit never matches; a new commit or a changed tree never matches, so an approval after it replays only on an unchanged checkout. A step, or the part after its last approval, that runs no command but reads a Config never replays: nothing could invalidate it.",
    authority: "Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-21, via the effect-ci Manager (env-declared): a command sees only the variables it declares, plus PATH, HOME and CI; declared values are inputs; on a laptop, neither a secret's value nor a hash of it is stored. The effect-ci Manager, 2026-12-21, on a step replaying what it left: \"if a tracked or read file's content differs from what the step started with, the step reruns.\" Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-21, on a reused step that overwrote an edited file: \"Get this fixed.\" (a written file that was there first is an input; anything unproven reruns). Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-16: \"when traced inputs match, replay the entire step, including skipping approval and CI.env; show `deploy ⚡ cached (previously approved)`. `--force` executes every step including approval.\" Superseded for the approval by Eric's decision, 2026-12-16: every approval is its own implicit step and plan node; the enclosing step is never replayed whole across it; the approval shows `⚡ previously approved` on its own node and the continuation reports its own status. Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-16: the decision is at the first own operation after the initial dependencies; the key includes the step body source and the workflow module graph (the workflow file and transitive imports), so changing any helper invalidates every step; later dependencies stay outside the comparison; a successful forced run records. Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-16: key a credential by its variable name plus the resolved account identity (an explicit CLOUDFLARE_ACCOUNT_ID), never the secret; rotation within the same account can replay, a different account must execute; when the account can't be established, don't assume it matches. Named tool caches under node_modules may be ignored; dependency installs still prevent replay. Shape A design (effect-composition.md): \"The runner replays any step whose traced inputs are unchanged … `cf deploy` replays the same way when the build output is unchanged.\" packages/ci/WORKSPACE.md § exec: an install always runs. packages/ci/SECRET.md § CI.env: \"The runner scrubs literal bound values of any length from stdout, stderr and failure diagnostics\" and \"scrubs both streams before caching or checkpointing.\" Decision by Eric Clemmons via the effect-ci Manager, 2026-12-18 (replay secret leak): \"a replayed step must never print a secret value, live or rotated, and a step record on disk must never contain one.\" Decision by Eric Clemmons (GitHub ericclemmons), 2026-12-18, via the effect-ci Manager (zero-command-step-reused): \"a step that runs no commands counts as reused when its replay key matches. The key is the step source, the workflow import graph, the credential identity AND the checked-out commit (or tree). A new commit always asks again, and a zero-command step must never match forever.\"",
    limits: "Dependencies a step yields after its first own operation are not compared before the decision. Package imports (node_modules) are not part of the module graph. A deploy target changed outside the checkout is not seen. Vite+ package scripts and remote runners are not generated. One platform's tracer.",
  },
  owns: ["src/step-replay.ts", "src/trace.ts", "src/index.ts#traceExec", "src/index.ts#redactBound"],
  timeout: 600_000,
  histories: {
    arbitrary: replayHistory,
    runs: 10, fixedSeeds: [20261205],
    states: ["deploy replayed", "replay after a fresh checkout", "replay beside an unrelated edit", "dependency replayed, step runs",
      "forced after a pass", "approval refused", "replay after a refusal", "body changed", "keyed variable changed",
      "replay after a rotated token", "helper changed", "unknown account runs", "replay without a credential",
      "platform changed", "helper removed or restored", "replay beside an unimported file", "optional file changed", "listed folder changed",
      "build replayed on a fresh checkout", "build recorded over a dist runs on a fresh checkout",
      "a step runs on what it left in a tracked file", "a rewritten file put back replays", "a rewrite that changed nothing replays", "tolerated failure runs again", "lockfile edited beside a tool cache read",
      "an incomplete trace never records", "an incomplete run still replays", "approval after a checkout-only step replays",
      "a new commit runs a checkout-only step", "a changed checkout-only step runs", "another account runs a checkout-only step",
      "a checkout with no commit never reuses", "a short secret printed", "an empty secret printed", "one secret the start of another printed",
      "a resolved secret printed under another name"],
    constructed: [
      { name: "an unchanged deploy replays", enters: ["deploy replayed"], build: (): ReplayHistory => H({}, {}) },
      { name: "a fresh checkout replays and restores dist", enters: ["deploy replayed", "replay after a fresh checkout", "build replayed on a fresh checkout"],
        build: (): ReplayHistory => H({}, { fresh: true }) },
      { name: "an edit no step's command reads", enters: ["deploy replayed", "replay beside an unrelated edit"],
        build: (): ReplayHistory => H({}, { edit: "b", value: 1 }) },
      { name: "an edited input runs build and deploy", enters: [], build: (): ReplayHistory => H({}, { edit: "a", value: 1 }) },
      // The recording run finds dist/ already there, so what it held is an input: a checkout without
      // it runs build again. Build then leaves the same dist/, and deploy replays.
      { name: "a fresh checkout runs a build recorded over an existing dist", enters: ["deploy replayed", "replay after a fresh checkout", "build recorded over a dist runs on a fresh checkout"],
        build: (): ReplayHistory => H({}, { edit: "a", value: 1 }, { fresh: true }) },
      { name: "a step that rewrote a tracked file runs on what it left, then replays",
        enters: ["a step runs on what it left in a tracked file", "a rewrite that changed nothing replays"], build: (): ReplayHistory => H({}, {}, {}) },
      { name: "a rewritten file put back replays the run that found it", enters: ["a rewritten file put back replays"],
        build: (): ReplayHistory => H({}, { edit: "format", value: 0 }) },
      { name: "an edited deploy body", enters: ["dependency replayed, step runs", "body changed"], build: (): ReplayHistory => H({}, { variant: 1 }) },
      { name: "a changed keyed variable", enters: ["keyed variable changed"], build: (): ReplayHistory => H({}, { env: 1 }) },
      { name: "another platform runs every step", enters: ["platform changed"], build: (): ReplayHistory => H({}, { arch: 1 }) },
      { name: "a removed helper runs every step", enters: ["helper removed or restored"], build: (): ReplayHistory => H({}, { helper: "missing" }) },
      { name: "a file the workflow doesn't import", enters: ["deploy replayed", "replay beside an unimported file"],
        build: (): ReplayHistory => H({}, { edit: "decoy", value: 1 }) },
      { name: "an optional file appears", enters: ["optional file changed"], build: (): ReplayHistory => H({}, { edit: "opt", value: 1 }) },
      { name: "a listed folder appears", enters: ["listed folder changed"], build: (): ReplayHistory => H({}, { edit: "extra", value: 1 }) },
      { name: "a listed folder gets a file", enters: ["listed folder changed"],
        build: (): ReplayHistory => H({ edit: "extra", value: 1 }, { edit: "extra", value: 2 }) },
      { name: "an edited helper runs every step", enters: ["helper changed"], build: (): ReplayHistory => H({}, { helper: 1 }) },
      { name: "a rotated token for the same account still replays", enters: ["deploy replayed", "replay after a rotated token"],
        build: (): ReplayHistory => H({}, { token: 1 }) },
      { name: "another token without an account id runs", enters: ["unknown account runs"],
        build: (): ReplayHistory => H({ env: "unset" }, { env: "unset", token: 1 }) },
      { name: "a short secret is scrubbed, then replays", enters: ["a short secret printed", "deploy replayed"],
        build: (): ReplayHistory => H({ secret: "short" }, { token: 1 }) },
      { name: "an empty secret prints as nothing, then replays", enters: ["an empty secret printed", "deploy replayed"],
        build: (): ReplayHistory => H({ secret: "empty" }, {}) },
      { name: "a secret that starts another is scrubbed whole", enters: ["one secret the start of another printed", "deploy replayed"],
        build: (): ReplayHistory => H({ secret: "prefix" }, { secret: "short" }) },
      { name: "a resolved secret under another name is scrubbed and never recorded", enters: ["a resolved secret printed under another name"],
        build: (): ReplayHistory => H({ secret: "alias" }, { token: 1 }) },
      { name: "no credential replays by account", enters: ["deploy replayed", "replay without a credential"],
        build: (): ReplayHistory => H({ token: "unset" }, { token: "unset" }) },
      { name: "a tolerated failed command runs again", enters: ["tolerated failure runs again"],
        build: (): ReplayHistory => H({ tolerate: true }, { tolerate: true }) },
      // Check reads build's cache under node_modules once it exists (the second run): a tool's cache,
      // not an installed dependency, so the lockfile is never its input.
      { name: "a lockfile edit beside a tool cache read replays", enters: ["deploy replayed", "lockfile edited beside a tool cache read"],
        build: (): ReplayHistory => H({ edit: "lock", value: 1 }, { edit: "a", value: 1 }, { edit: "lock", value: 2 }) },
      { name: "an incomplete trace never records", enters: ["an incomplete trace never records"],
        build: (): ReplayHistory => H({ incomplete: true }, {}) },
      { name: "an incomplete run still replays a complete record", enters: ["deploy replayed", "an incomplete run still replays"],
        build: (): ReplayHistory => H({}, { incomplete: true }, {}) },
      { name: "an approval after a checkout-only step replays", enters: ["approval after a checkout-only step replays"],
        build: (): ReplayHistory => H({}, {}) },
      { name: "a new commit asks again, then replays", enters: ["a new commit runs a checkout-only step", "approval after a checkout-only step replays"],
        build: (): ReplayHistory => H({}, { commit: true }, {}) },
      { name: "a changed checkout-only step asks again", enters: ["a changed checkout-only step runs"], build: (): ReplayHistory => H({}, { variant: 1 }) },
      { name: "another account asks again after a checkout-only step", enters: ["another account runs a checkout-only step"], build: (): ReplayHistory => H({}, { env: 1 }) },
      { name: "a checkout with no commit asks every time", enters: ["a checkout with no commit never reuses"],
        build: (): ReplayHistory => ({ ...H({}, {}), unborn: true }) },
      { name: "force asks again", enters: ["forced after a pass"], build: (): ReplayHistory => H({}, { force: true }) },
      { name: "a refusal keeps the last record", enters: ["approval refused", "replay after a refusal", "deploy replayed", "forced after a pass"],
        build: (): ReplayHistory => H({}, { force: true, approve: false }, {}) },
      { name: "an edit back to an older passing input runs again", enters: [],
        build: (): ReplayHistory => H({}, { edit: "a", value: 1 }, { edit: "a", value: 0 }) },
    ],
  },
  model: h => owed(h),
  reached: (h, _trace, expected) => states(h, expected as Owed),
  driver,
  check: (_h, trace: ReadonlyArray<Observation>, expected) =>
    differs("runs", LAW, trace.find(o => o.checkpoint === "runs")?.value, (expected as Owed).runs) ?? pass,
  calibrations: [
    { name: "replays a step on what it left in a tracked file", law: LAW,
      history: { constructed: "a step that rewrote a tracked file runs on what it left, then replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: r.executed.filter(step => step !== "format"), statuses: { ...r.statuses, format: "reused" } } : r) } : o) },
    { name: "deploys again when nothing changed", law: LAW, history: { constructed: "an unchanged deploy replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: ["install", "deploy"], secrets: 3 } : r) } : o) },
    { name: "replays a deploy whose dist changed", law: LAW, history: { constructed: "an edited input runs build and deploy" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: ["install"] } : r) } : o) },
    { name: "replays a deploy for an unknown account", law: LAW, history: { constructed: "another token without an account id runs" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: ["install"], approvals: 0, secrets: 0 } : r) } : o) },
    { name: "replays after a helper changed", law: LAW, history: { constructed: "an edited helper runs every step" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: ["install"], approvals: 0, secrets: 0 } : r) } : o) },
    { name: "replays a step whose command failed", law: LAW, history: { constructed: "a tolerated failed command runs again" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: r.executed.filter(step => step !== "check" && step !== "failed check").concat() } : r) } : o) },
    { name: "restores a tool's cache on a fresh checkout", law: LAW, history: { constructed: "a fresh checkout replays and restores dist" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, stamp: true } : r) } : o) },
    { name: "prints no command for a replayed step", law: LAW, history: { constructed: "an unchanged deploy replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, replays: r.replays.map(line => line.replace(/^.* ⚡ cached$/, "undefined ⚡ cached")) } : r) } : o) },
    { name: "runs check after a lockfile edit", law: LAW, history: { constructed: "a lockfile edit beside a tool cache read replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 2 ? { ...r, executed: ["install", "check", ...r.executed.slice(1)] } : r) } : o) },
    { name: "records an incomplete trace", law: LAW, history: { constructed: "an incomplete trace never records" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, executed: ["install"], approvals: 1, secrets: 0 } : r) } : o) },
    { name: "asks again after an unchanged checkout-only step", law: LAW, history: { constructed: "an approval after a checkout-only step replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gated: { ...r.gated, fetch: "complete", asked: 1, previouslyApproved: 0 } } : r) } : o) },
    { name: "matches a checkout-only step across a new commit", law: LAW, history: { constructed: "a new commit asks again, then replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gated: { ...r.gated, fetch: "reused", asked: 0, previouslyApproved: 1 } } : r) } : o) },
    { name: "matches a checkout-only step whose source changed", law: LAW, history: { constructed: "a changed checkout-only step asks again" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gated: { ...r.gated, fetch: "reused", asked: 0, previouslyApproved: 1 } } : r) } : o) },
    { name: "matches a checkout-only step for another account", law: LAW, history: { constructed: "another account asks again after a checkout-only step" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gated: { ...r.gated, fetch: "reused", asked: 0, previouslyApproved: 1 } } : r) } : o) },
    { name: "replays a step part that only resolves a secret", law: LAW, history: { constructed: "an approval after a checkout-only step replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gated: { ...r.gated, secrets: 0 } } : r) } : o) },
    { name: "matches a checkout-only step in a checkout with no commit", law: LAW, history: { constructed: "a checkout with no commit asks every time" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, gated: { ...r.gated, fetch: "reused", asked: 0, previouslyApproved: 1 } } : r) } : o) },
    { name: "stages the checkout's files", law: LAW, history: { constructed: "an edited input runs build and deploy" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, staged: 1 } : r) } : o) },
    { name: "leaves a scratch folder", law: LAW, history: { constructed: "an approval after a checkout-only step replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map(r => ({ ...r, leftovers: r.leftovers + 1 })) } : o) },
    { name: "reads the tree without the index", law: LAW, history: { constructed: "an approval after a checkout-only step replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map(r => ({ ...r, copies: 0 })) } : o) },
    { name: "replays a rotated secret's old value", law: LAW, history: { constructed: "a rotated token for the same account still replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, leaked: ["cloudflare_deploy_token-value-0"],
          output: { ...r.output, deploy: r.output.deploy!.replace("key=[redacted]", "key=cloudflare_deploy_token-value-0") } } : r) } : o) },
    { name: "stores a secret value in a step record", law: LAW, history: { constructed: "an unchanged deploy replays" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map(r => ({ ...r, leaked: ["cloudflare_deploy_token-value-0"] })) } : o) },
    { name: "does not restore dist on a fresh checkout", law: LAW, history: { constructed: "a fresh checkout replays and restores dist" },
      corrupt: trace => trace.map(o => o.checkpoint === "runs"
        ? { ...o, value: (o.value as Array<RunOwed>).map((r, i) => i === 1 ? { ...r, dist: null } : r) } : o) },
  ],
})
