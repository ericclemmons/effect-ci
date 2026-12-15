import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

const signal = () => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { resolve, promise }
}

const fixture = () => {
  const coordinator = CI.makeStepCoordinator()
  const log: string[] = []
  const start = async (id: string, policy: CI.StepConcurrency, fail = false) => {
    const entered = signal()
    const release = signal()
    const publish = CI.step("publish", () => Effect.gen(function* () {
      log.push(`start ${id}`)
      entered.resolve()
      yield* Effect.promise(() => release.promise)
      if (fail) {
        return yield* Effect.fail({ _tag: "BuildFailed" })
      }
      return id
    }).pipe(Effect.ensuring(Effect.sync(() => { log.push(`end ${id}`) }))), { concurrency: policy })
    const run = CI.workflow(`flow-${id}`, function* () { return yield* publish })
    const done = CI.runPromise(run, {
      output: "silent", coordinator,
      event: { _tag: "Push", raw: { provider: "github" }, ref: `refs/heads/${id}` },
    }).then(({ value, plan }) => value ?? plan.nodes.at(-1)?.status,
      error => error.reason ?? error._tag ?? error.message)
    await new Promise(resolve => setImmediate(resolve))
    return { started: entered.promise, release: release.resolve, done }
  }
  return { log, start }
}

test("latest pending wins, a busy skip does not evict it, and other groups run", { timeout: 5000 }, async () => {
  const { start, log } = fixture()
  const a = await start("a", { group: "Prod" })
  await a.started
  const b = await start("b", { group: "prod" })
  const c = await start("c", { group: "PROD" })
  assert.equal(await b.done, "replaced")
  const skip = await start("skip", { group: "prod", skipIfBusy: true })
  assert.equal(await skip.done, "skipped")
  const d = await start("d", { group: event => event.ref! })
  await d.started
  d.release()
  assert.equal(await d.done, "d")
  assert.deepEqual(log, ["start a", "start d", "end d"])
  a.release()
  await c.started
  c.release()
  assert.deepEqual(await Promise.all([a.done, c.done]), ["a", "c"])
  assert.deepEqual(log.slice(-3), ["end a", "start c", "end c"])
})

test("cancellation waits for cleanup; no admission happens during planning", { timeout: 5000 }, async () => {
  const { start, log } = fixture()
  const a = await start("a", { group: "main" })
  await a.started
  const b = await start("b", { group: "main", cancelInProgress: event => event._tag === "Push" })
  assert.equal(await a.done, "canceled")
  await b.started
  assert.deepEqual(log, ["start a", "end a", "start b"])
  b.release()
  assert.equal(await b.done, "b")
  const step = CI.step("post", Effect.void, { concurrency: { group: "main" } })
  const workflow = CI.workflow("ship", step)
  await CI.runPromise(workflow, { output: "silent", mode: "plan" })
  await assert.rejects(CI.runPromise(workflow, { output: "silent" }), /coordinator/)
  assert.throws(() => CI.step("bad", Effect.void, {
    concurrency: { group: "main", queue: "max", cancelInProgress: true },
  }), /max/)
})

test("max admits 100 waiters in order and releases the permit on failure", { timeout: 10000 }, async () => {
  const { start, log } = fixture()
  const policy = { group: "production", queue: "max" } as const
  const owner = await start("owner", policy, true)
  await owner.started
  const pending = []
  for (let i = 0; i < 100; i++) {
    pending.push(await start(String(i), policy))
  }
  assert.equal(await (await start("overflow", policy)).done, "full")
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
