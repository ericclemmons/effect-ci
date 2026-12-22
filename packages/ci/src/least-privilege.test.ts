// Least privilege for secrets, locally (`ci run`): a variable a workflow declares as a secret
// (CI.secret or CI.env, in any step) never reaches another step's commands, whichever step runs
// first. The host half is apps/effect-ci/src/host-least-privilege.test.ts.
import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

test("a secret one step declares is withheld from a step that runs before it", { todo: "known gap: a CI.secret-only name leaves the environment when its step declares it; CI.env names (EFFECT_CI_ENV) are withheld from the start" }, async (t) => {
  const previous = { ...process.env }
  t.after(() => { process.env = previous })
  process.env.LP_DEPLOY_TOKEN = "lp-canary-1234"
  const workflow = CI.workflow("lp", function* () {
    const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
    yield* CI.step("lint", function* () { yield* (yield* checkout).exec('test -z "${LP_DEPLOY_TOKEN+x}"') })
    yield* CI.step("deploy", function* () { yield* CI.secret("LP_DEPLOY_TOKEN") })
  })
  await CI.runPromise(workflow, { output: "silent" })
})

test("a secret is withheld from a concurrent step's commands", { todo: "known gap: a CI.secret-only name leaves the environment when its step declares it; CI.env names (EFFECT_CI_ENV) are withheld from the start" }, async (t) => {
  const previous = { ...process.env }
  t.after(() => { process.env = previous })
  process.env.LP_CONCURRENT_TOKEN = "lp-canary-5678"
  const workflow = CI.workflow("lp-concurrent", function* () {
    const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
    const lint = CI.step("lint", function* () { yield* (yield* checkout).exec('test -z "${LP_CONCURRENT_TOKEN+x}"') })
    const deploy = CI.step("deploy", function* () {
      yield* Effect.sleep(50)
      yield* CI.secret("LP_CONCURRENT_TOKEN")
    })
    yield* Effect.all([lint, deploy], { concurrency: "unbounded" })
  })
  await CI.runPromise(workflow, { output: "silent" })
})

// What holds today: a name in EFFECT_CI_ENV (every operator secret on the host) is withheld from
// every command from the start, whichever step runs first or alongside.
test("a CI.env secret is withheld from every other step, before and alongside its own", async (t) => {
  const previous = { ...process.env }
  t.after(() => { process.env = previous })
  process.env.LP_ENV_TOKEN = "lp-canary-env-1"
  process.env.EFFECT_CI_ENV = "LP_ENV_TOKEN"
  const workflow = CI.workflow("lp-env", function* () {
    const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
    const lint = CI.step("lint", function* () { yield* (yield* checkout).exec('test -z "${LP_ENV_TOKEN+x}"') })
    const deploy = CI.step("deploy", function* () {
      const w = yield* checkout
      yield* w.exec('test -z "${LP_ENV_TOKEN+x}"')
      yield* CI.env("LP_ENV_TOKEN")
      yield* w.exec('test "$LP_ENV_TOKEN" = lp-canary-env-1 && sh -c \'test "$LP_ENV_TOKEN" = lp-canary-env-1\'')
    })
    const after = CI.step("after", function* () { yield* deploy; yield* (yield* checkout).exec('test -z "${LP_ENV_TOKEN+x}"') })
    yield* lint
    yield* Effect.all([deploy, after, CI.step("alongside", function* () { yield* (yield* checkout).exec('test -z "${LP_ENV_TOKEN+x}"') })], { concurrency: "unbounded" })
  })
  await CI.runPromise(workflow, { output: "silent" })
})
