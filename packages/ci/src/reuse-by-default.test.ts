import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"
import { writesNothing } from "./input-evidence-match.ts"
import { ApprovalReplay, type ApprovalReplayInput } from "./internal.ts"

const traced = (task: string) => ({ trace: { tool: "vite-plus" as const, task } })

/** Runs `workflow` against a check cache that holds a pass for every request, and says
 * which steps asked it, what they asked, and which commands still ran. */
const run = async (workflow: CI.Workflow<unknown>, cache: { readonly reusesSteps?: true } = { reusesSteps: true }) => {
  const asked: Array<CI.CheckCacheRequest> = []
  const ran: Array<string> = []
  const result = await CI.runPromise(workflow, {
    output: "silent",
    executor: { execute: ({ command }) => Effect.sync(() => { ran.push(command); return { exitCode: 0, stdout: "", stderr: "" } }) },
    checkCache: {
      ...cache,
      lookup: request => Effect.sync(() => { asked.push(request); return true }),
      record: () => Effect.void,
    },
  })
  return { asked: asked.map(request => ({ stepId: request.stepId, onlyWithoutWrites: request.onlyWithoutWrites ?? false })), ran, result }
}

test("side-effect names: deploy, release and publish scripts never count as reusable", () => {
  for (const name of ["deploy", "deploy:preview", "release-npm", "publish", "db.migrate", "prepublishOnly", "postversion",
    "preinstall", "changeset", "docs:deploy", "ship", "push"])
    assert.equal(CI.looksLikeSideEffect(name), true, name)
  for (const name of ["lint", "typecheck", "test", "test:unit", "build", "prebuild", "check", "format", "check:effect", "docs:build", "build:dev"])
    assert.equal(CI.looksLikeSideEffect(name), false, name)
  // A harmless name whose command deploys, publishes or pushes is a side effect too.
  assert.equal(CI.looksLikeSideEffect("ci", "wrangler deploy"), true)
  assert.equal(CI.looksLikeSideEffect("ci", "pnpm -r publish --access public"), true)
  assert.equal(CI.looksLikeSideEffect("typecheck", "svelte-kit sync && tsc --noEmit"), false)
})

test("every step is reusable by default; explicit side effects never are", () => {
  const plain = { id: "build" }
  assert.equal(CI.reusableBy(plain), "step")
  assert.equal(CI.reusableBy({ ...plain, check: true }), "check")
  assert.equal(CI.reusableBy({ ...plain, sideEffect: true }), undefined)
  assert.equal(CI.reusableBy({ id: "deploy" }), undefined)
  assert.equal(CI.reusableBy({ ...plain, rollback: { id: "undo", effect: Effect.void } }), undefined)
  // Like step replay, a concurrency group alone does not stop reuse.
  assert.equal(CI.reusableBy({ ...plain, concurrency: "production" } as Parameters<typeof CI.reusableBy>[0]), "step")
  // An explicit check stays a check: the author vouched it has no side effects.
  assert.equal(CI.reusableBy({ id: "deploy", check: true }), "check")
})

test("a plain step asks the receipt store, and only for a pass that wrote nothing", async () => {
  const build = CI.step("build", function* () {
    return yield* CI.Workspace.local("/fixture").exec("vp run build", traced("build"))
  })
  const lint = CI.step("lint", function* () {
    yield* CI.Workspace.local("/fixture").exec("vp run lint", traced("lint"))
  }).pipe(CI.check)
  const { asked, ran, result } = await run(CI.workflow("reuse", function* () {
    yield* lint
    return yield* build
  }))
  assert.deepEqual(asked.sort((a, b) => a.stepId.localeCompare(b.stepId)),
    [{ stepId: "build", onlyWithoutWrites: true }, { stepId: "lint", onlyWithoutWrites: false }])
  assert.deepEqual(ran, [])
  assert.deepEqual(result.plan.nodes.map(node => [node.id, node.status]).sort(), [["build", "verified"], ["lint", "verified"]])
})

test("a deploy, a seed, a CI.sideEffect or a rollback always runs", async () => {
  const undo = CI.step<void>("undo", function* () {})
  const steps = [
    CI.step("deploy", function* () { yield* CI.Workspace.local("/fixture").exec("vp run deploy", traced("deploy")) }),
    CI.step("seed db", function* () { yield* CI.Workspace.local("/fixture").exec("vp run fixtures", traced("fixtures")) }),
    CI.step("cache warm", function* () { yield* CI.Workspace.local("/fixture").exec("vp run warm", traced("warm")) }).pipe(CI.sideEffect),
    CI.step("swap", function* () { yield* CI.Workspace.local("/fixture").exec("vp run swap", traced("swap")) }).pipe(CI.rollback(undo)),
  ]
  const { asked, ran } = await run(CI.workflow("effects", () => CI.all(steps)))
  assert.deepEqual(asked, [])
  assert.deepEqual(ran.sort(), ["vp run deploy", "vp run fixtures", "vp run swap", "vp run warm"])
})

test("a plain step asks only an adapter that keeps what a pass wrote, and only for a traced command", async () => {
  const build = CI.step("build", function* () {
    const workspace = CI.Workspace.local("/fixture")
    yield* workspace.exec("vp run build", traced("build"))
    yield* workspace.exec("node scripts/stamp.ts", { trace: false })
  })
  const legacy = await run(CI.workflow("legacy", () => build), {})
  assert.deepEqual(legacy.asked, [])
  assert.deepEqual(legacy.ran, ["vp run build", "node scripts/stamp.ts"])
  const current = await run(CI.workflow("current", () => build))
  assert.deepEqual(current.asked, [{ stepId: "build", onlyWithoutWrites: true }])
  assert.deepEqual(current.ran, ["node scripts/stamp.ts"])
})

test("CI.sideEffect and CI.check exclude each other", () => {
  const step = CI.step("x", function* () {})
  assert.throws(() => CI.sideEffect(CI.check(step)), /is a CI.check/)
  assert.throws(() => CI.check(CI.sideEffect(step)), /CI.sideEffect/)
})

test("only evidence that says it wrote nothing stands in for a default step", () => {
  const base = { root: ".", inputs: {}, env: {} }
  assert.equal(writesNothing({ ...base, writes: [] }), true)
  assert.equal(writesNothing({ ...base, writes: ["dist/index.js"] }), false)
  // A receipt from before writes were recorded: unknown, so not reused.
  assert.equal(writesNothing(base), false)
})

test("zero-config scripts are checks, except side effects", () => {
  const manifest = { name: "app", scripts: { lint: "eslint .", build: "vite build", deploy: "wrangler deploy", ci: "wrangler deploy" } }
  // What a step is, read through the markers that refuse each other.
  const kind = (effect: Effect.Effect<unknown, unknown, any>) => {
    const marked = (mark: () => unknown) => { try { return !!mark() } catch { return false } }
    return !marked(() => CI.sideEffect(effect)) ? "check" : !marked(() => CI.check(effect)) ? "side effect" : "step"
  }
  const kinds = (program: { readonly steps: Record<string, Effect.Effect<unknown, unknown, any>> }) =>
    Object.fromEntries(Object.entries(program.steps).map(([name, effect]) => [name, kind(effect)]))
  // The CLI's zero-config scripts are goals of their own: checks.
  assert.deepEqual(kinds(CI.fromPackageJson(manifest, { checks: true })),
    { lint: "check", build: "check", deploy: "side effect", ci: "side effect" })
  // Composed into a workflow, a script keeps its workspace for later steps: reusable by default, as a step.
  assert.deepEqual(kinds(CI.fromPackageJson(manifest)),
    { lint: "step", build: "step", deploy: "side effect", ci: "side effect" })
})

test("an approved step with the same inputs reuses its pass and its approval", async () => {
  // A replay store with the host's rule: an earlier approval of the same request replays
  // when everything before it was reused or verified.
  const approved = new Set<string>()
  const keyOf = (input: ApprovalReplayInput) => `${input.approval.id}@${input.approval.key}`
  const replay = {
    decide: (input: ApprovalReplayInput) => Effect.succeed(!input.force &&
      input.upstream.every(({ status }) => status === "reused" || status === "verified") && approved.has(keyOf(input)) ? "replay" as const : "ask" as const),
    approved: (input: ApprovalReplayInput) => Effect.sync(() => { approved.add(keyOf(input)) }),
  }
  const review = CI.step("review", function* () {
    const workspace = CI.Workspace.local("/fixture")
    yield* workspace.exec("vp run test", traced("test"))
    yield* CI.approval({ title: "Looks right?", summary: "Tests passed." })
    yield* workspace.exec("vp run e2e", traced("e2e"))
  })
  const run = async (passes: boolean) => {
    const asked: Array<string> = [], ran: Array<string> = [], looked: Array<string> = []
    const workflow = CI.workflow("approved", () => review)
    const result = await CI.runPromise(CI.workflow(workflow.id, workflow.effect.pipe(Effect.provideService(ApprovalReplay, replay))), {
      output: "silent",
      approval: { request: request => Effect.sync(() => { asked.push(request.requestId); return { decision: "approved" as const, actor: "eric" } }) },
      executor: { execute: ({ command }) => Effect.sync(() => { ran.push(command); return { exitCode: 0, stdout: "", stderr: "" } }) },
      checkCache: {
        reusesSteps: true,
        lookup: request => Effect.sync(() => { looked.push(request.command); return passes }),
        record: () => Effect.void,
      },
    })
    const node = result.plan.nodes.find(node => node.id === "review")
    return { asked, ran, looked, status: node?.status, approval: node?.approvals?.[0]?.status }
  }
  const first = await run(false)
  assert.deepEqual(first, { asked: ["approved:review:1"], ran: ["vp run test", "vp run e2e"], looked: ["vp run test", "vp run e2e"],
    status: "complete", approval: "approved" })
  // Same inputs: both commands are verified by their receipts, and the approval replays without asking.
  const second = await run(true)
  assert.deepEqual(second, { asked: [], ran: [], looked: ["vp run test", "vp run e2e"], status: "verified", approval: "reused" })
})
