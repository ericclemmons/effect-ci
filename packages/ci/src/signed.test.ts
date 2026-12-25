import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

const key = `ssh-ed25519 ${"A".repeat(68)}`, other = `ssh-ed25519 ${"B".repeat(68)}`
const steps = () => [CI.step("lint", function* () {}), CI.step("test", function* () {}), CI.step("build", function* () {})] as const
const planned = async (workflow: CI.Workflow<unknown>) => Object.fromEntries((await CI.runPromise(workflow, { mode: "plan", output: "silent" })).plan.nodes
  .map(({ id, signed, trusted }) => [id, [signed ? "signed" : "", ...Object.keys(trusted ?? {})].filter(Boolean).join(" ")]))

test("signed and trusted hold for one check, a group, or a whole workflow, and only there", async () => {
  const [lint, unit, build] = steps(), people = CI.trust({ sam: key })
  assert.deepEqual(await planned(CI.workflow("one", function* () { yield* CI.all([lint, unit.pipe(Effect.provide([CI.signed, people])), build]) })), { lint: "", test: "signed sam", build: "" })
  assert.deepEqual(await planned(CI.workflow("group", function* () { yield* CI.all([CI.all([lint, unit]).pipe(Effect.provide([CI.signed, people])), build]) })), { lint: "signed sam", test: "signed sam", build: "" })
  assert.deepEqual(await planned(CI.on(["Push"], CI.all([lint, unit, build])).pipe(CI.provide(CI.signed, people))), { lint: "signed sam", test: "signed sam", build: "signed sam" })
})

test("sign and trust are said apart, and nothing says them by default", async () => {
  const [lint, unit, build] = steps()
  assert.deepEqual(await planned(CI.workflow("apart", function* () { yield* CI.all([lint.pipe(Effect.provide(CI.signed)), unit.pipe(Effect.provide(CI.trust({ sam: key }))), build]) })), { lint: "signed", test: "sam", build: "" })
})

test("the innermost trust counts, and a trusted step can still be found by its export", async () => {
  const [lint] = steps()
  const { plan } = await CI.runPromise(CI.workflow("inner", function* () { yield* lint.pipe(Effect.provide(CI.trust({ ada: other }))) }).pipe(CI.provide(CI.trust({ sam: key }))), { mode: "plan", output: "silent" })
  assert.deepEqual(plan.nodes[0]!.trusted, { ada: other })
  assert.equal(plan.nodes[0]!.provided, undefined, "it is no service of the project's")
})

test("only an SSH ed25519 public key can be trusted", () => {
  for (const wrong of ["", "ssh-rsa AAAA", "-----BEGIN OPENSSH PRIVATE KEY-----"]) assert.throws(() => CI.trust({ sam: wrong }), /the key of sam isn't an SSH ed25519 public key/)
  assert.doesNotThrow(() => CI.trust({ sam: `${key} sam@laptop` }))
})
