import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

const signal = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { resolve, promise }
}

type Decide = (runs: ReadonlyArray<CI.GroupRun>) => Effect.Effect<boolean, unknown>

const fixture = () => {
  const coordinator = CI.makeStepCoordinator()
  const log: string[] = []
  /** Starts a run whose workflow reads the group, decides, then yields the grouped `publish` step. */
  const start = async (id: string, group: CI.StepConcurrency, options: { fail?: boolean; decide?: Decide } = {}) => {
    const entered = signal()
    const release = signal()
    const publish = CI.step("publish", () => Effect.gen(function* () {
      log.push(`start ${id}`)
      entered.resolve()
      yield* Effect.promise(() => release.promise)
      if (options.fail) {
        return yield* Effect.fail({ _tag: "BuildFailed" })
      }
      return id
    }).pipe(Effect.ensuring(Effect.sync(() => { log.push(`end ${id}`) })))).pipe(CI.concurrency(group))
    const run = CI.workflow(`flow-${id}`, function* () {
      const runs = yield* CI.runs(group)
      if (options.decide && !(yield* options.decide(runs))) return "skipped"
      return yield* publish
    })
    const done = CI.runPromise(run, {
      output: "silent", coordinator,
      event: CI.Event.Push({ ref: `refs/heads/${id}`, raw: { provider: "github" } }),
    }).then(({ value }) => value, error => error.reason ?? error._tag ?? error.message)
    // Return once this run has joined its group, or finished without joining.
    const name = (typeof group === "function" ? `refs/heads/${id}` : group).toLowerCase()
    let settled = false
    void done.then(() => { settled = true })
    while (!settled && !(await Effect.runPromise(coordinator.runs(name))).some(run => run.ref === `refs/heads/${id}`)) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    return { started: entered.promise, release: release.resolve, done }
  }
  return { log, start, coordinator }
}

const cancelAll: Decide = runs => Effect.as(CI.all(runs.map(run => run.cancel)), true)

test("a group runs one at a time in arrival order; other groups run alongside", { timeout: 5000 }, async () => {
  const { start, log } = fixture()
  const a = await start("a", "Prod")
  await a.started
  const b = await start("b", "prod")
  const c = await start("c", "PROD")
  const d = await start("d", event => event.ref!)
  await d.started
  d.release()
  assert.equal(await d.done, "d")
  assert.deepEqual(log, ["start a", "start d", "end d"])
  a.release()
  await b.started
  b.release()
  await c.started
  c.release()
  assert.deepEqual(await Promise.all([a.done, b.done, c.done]), ["a", "b", "c"])
  assert.deepEqual(log.slice(3), ["end a", "start b", "end b", "start c", "end c"])
})

test("CI.runs lists the group; cancel-in-progress waits for the owner's cleanup", { timeout: 5000 }, async () => {
  const { start, log } = fixture()
  const a = await start("a", "main")
  await a.started
  const seen: Array<ReadonlyArray<{ status: string; ref: string | undefined }>> = []
  const b = await start("b", "main", { decide: runs => {
    seen.push(runs.map(({ status, ref }) => ({ status, ref })))
    return cancelAll(runs)
  } })
  assert.equal(await a.done, "canceled")
  await b.started
  assert.deepEqual(seen, [[{ status: "running", ref: "refs/heads/a" }]])
  assert.deepEqual(log, ["start a", "end a", "start b"])
  b.release()
  assert.equal(await b.done, "b")
})

test("keep latest drops the waiting runs; skip-if-running skips; same-branch cancel spares others", { timeout: 5000 }, async () => {
  const { start, log } = fixture()
  const owner = await start("owner", "deploy")
  await owner.started
  const old = await start("old", "deploy")
  const latest = await start("latest", "deploy", {
    decide: runs => Effect.as(CI.all(runs.filter(run => run.status === "waiting").map(run => run.cancel)), true),
  })
  assert.equal(await old.done, "canceled")
  const skip = await start("skip", "deploy", { decide: runs => Effect.succeed(runs.length === 0) })
  assert.equal(await skip.done, "skipped")
  const mine = await start("mine", "deploy", {
    decide: runs => Effect.as(CI.all(runs.filter(run => run.ref === "refs/heads/mine").map(run => run.cancel)), true),
  })
  owner.release()
  await latest.started
  latest.release()
  await mine.started
  mine.release()
  assert.deepEqual(await Promise.all([owner.done, latest.done, mine.done]), ["owner", "latest", "mine"])
  assert.deepEqual(log, ["start owner", "end owner", "start latest", "end latest", "start mine", "end mine"])
})

test("planning reads an empty group and takes no turn; execution needs a coordinator", async () => {
  const step = CI.step("post", Effect.void).pipe(CI.concurrency("main"))
  const workflow = CI.workflow("ship", function* () {
    const runs = yield* CI.runs("main")
    yield* step
    return runs
  })
  assert.deepEqual((await CI.runPromise(workflow, { output: "silent", mode: "plan" })).value, [])
  await assert.rejects(CI.runPromise(workflow, { output: "silent" }), /coordinator/)
})

test("100 wait in order, the next is refused, and a failure releases the turn", { timeout: 10000 }, async () => {
  const { start, log } = fixture()
  const owner = await start("owner", "production", { fail: true })
  await owner.started
  const pending = []
  for (let i = 0; i < 100; i++) {
    pending.push(await start(String(i), "production"))
  }
  assert.equal(await (await start("overflow", "production")).done, "full")
  assert.deepEqual(log, ["start owner"])
  owner.release()
  assert.equal(await owner.done, "BuildFailed")
  for (const [i, run] of pending.entries()) {
    await run.started
    run.release()
    assert.equal(await run.done, String(i))
  }
  assert.deepEqual(log.slice(2), pending.flatMap((_, i) => [`start ${i}`, `end ${i}`]))
})
