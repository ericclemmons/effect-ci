import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

const key = `ssh-ed25519 ${"A".repeat(68)}`, people = CI.trusted({ sam: key })
const plan = (body: () => Generator<any, any, any>) => CI.runPromise(CI.workflow("ci", body), { mode: "plan", output: "silent" })
const refused = (body: () => Generator<any, any, any>, why: RegExp) => assert.rejects(plan(body), why)
const undo = CI.step("undo", function* () {})
/** As code without types would: the plan refuses what TypeScript would have. */
const untyped = people as unknown as <A>(self: A) => A

test("a trusted step keeps its people through other pipes, in any order", async () => {
  const lint = CI.step("lint", function* () { yield* (yield* CI.workspace).exec("npm run lint") }).pipe(people)
  const typecheck = CI.step("typecheck", function* () {}).pipe(Effect.provide(CI.container({ memory: "8 GiB" })), people)
  const { plan: { nodes } } = await plan(function* () { yield* CI.all([lint, typecheck, undo]) })
  assert.deepEqual(Object.fromEntries(nodes.map(({ id, trusted }) => [id, trusted && Object.keys(trusted)])), { install: undefined, lint: ["sam"], typecheck: ["sam"], undo: undefined })
  assert.deepEqual(nodes.find(({ id }) => id === "typecheck")!.container, { memory: "8 GiB" })
})

test("TypeScript refuses a step that does more than check", () => {
  // Never run: the types are the test.
  const refuses = () => [
    // @ts-expect-error a secret
    CI.step("a", function* () { yield* CI.secret("TOKEN") }).pipe(people),
    // @ts-expect-error a variable that may be one
    CI.step("b", function* () { yield* CI.optional(CI.env("TOKEN")) }).pipe(people),
    // @ts-expect-error an approval
    CI.step("c", function* () { yield* CI.approval({ title: "Ship?", summary: "" }) }).pipe(people),
    // @ts-expect-error it runs every time
    CI.step("d", function* () {}).pipe(CI.always, people),
    // @ts-expect-error it changes something
    CI.step("e", function* () {}).pipe(CI.rollback(undo), people),
    // @ts-expect-error it runs only sometimes
    CI.step("f", function* () {}).pipe(CI.when(CI.Condition.event("Push")), people),
    // @ts-expect-error it hands something to whoever asks for it
    CI.step("g", function* () { return "dist" }).pipe(people),
  ]
  assert.equal(typeof refuses, "function")
})

test("a plan refuses what TypeScript can't see, or wasn't asked", async () => {
  const build = CI.step("build", function* () {}).pipe(people)
  await refused(function* () { yield* CI.step("deploy", function* () { yield* build }) }, /A pass of build can't count from another machine: deploy uses it, and may need the files it writes/)
  const secret = CI.step("secret", function* () { yield* CI.secret("TOKEN") })
  await refused(function* () { yield* CI.step("lint", function* () { yield* secret }).pipe(people) }, /secret is given TOKEN/)
  await refused(function* () { yield* untyped(CI.step("lint", function* () { yield* CI.approval({ title: "Ship?", summary: "s" }) })) }, /it asks for an approval/)
  await refused(function* () { yield* CI.step("lint", function* () {}).pipe(people, CI.always) }, /it runs every time/)
  await refused(function* () { yield* untyped(CI.step("ship", function* () {}).pipe(CI.rollback(undo))) }, /it has a rollback, so it changes something/)
})

test("only an SSH ed25519 public key can be trusted", () => {
  for (const wrong of ["", "ssh-rsa AAAA", "-----BEGIN OPENSSH PRIVATE KEY-----"]) assert.throws(() => CI.trusted({ sam: wrong }), /the key of sam isn't an SSH ed25519 public key/)
  assert.doesNotThrow(() => CI.trusted({ sam: `${key} sam@laptop` }))
})
