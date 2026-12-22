// A step can only use a workspace it was given: the plan reads what a step needs from what it yields.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

const planned = (body: () => Generator<any, any, any>) => CI.runPromise(CI.workflow("w", body), { mode: "plan", output: "silent" })
const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

for (const [use, call] of [
  ['exec("npm test")', (workspace: CI.Workspace) => workspace.exec("npm test")],
  ['readFile("a.txt")', (workspace: CI.Workspace) => workspace.readFile("a.txt")],
  ['exists("a.txt")', (workspace: CI.Workspace) => workspace.exists("a.txt")],
] as const) test(`${use} in a workspace the step captured is refused, and the error shows the right form`, async () => {
  const message = `test uses a workspace it never asked for. Yield it inside the step:

  CI.step("test", function* () {
    const workspace = yield* CI.workspace
    yield* workspace.${use}
  })

A function that makes this step takes no workspace: () => CI.step("test", …)
`
  for (const body of [(workspace: CI.Workspace) => call(workspace), (workspace: CI.Workspace) => function* () { yield* call(workspace) }])
    await assert.rejects(planned(function* () {
      const workspace = yield* checkout
      // Catching errors doesn't hide it.
      yield* Effect.ignore(CI.step("test", body(workspace) as Effect.Effect<unknown>))
    }), (error: Error) => String(error.message).includes(message) || assert.fail(String(error.message)))
})

test("a workspace a step was given is its own: yielded, checked out, restored, or used by the workflow itself", async () => {
  await planned(function* () {
    const workspace = yield* checkout
    yield* workspace.exec("in the workflow")
    yield* CI.step("yields", function* () {
      const own = yield* checkout
      yield* own.directory("app").exec("a")
      return yield* own.exists("b")
    })
    yield* CI.step("checks out", function* () { yield* (yield* (yield* CI.Source).checkout({ directory: "app" })).exec("a") })
    const build = CI.step("build", function* () { return yield* CI.Artifact.publish(yield* checkout, { name: "dist", paths: ["dist"] }) })
    yield* CI.step("restores", function* () { yield* (yield* CI.Artifact.restore(yield* build)).exec("a") })
  })
})

test("a workspace a step returns inside an object is ordinary code", async () => {
  const versioned = CI.step("versioned", function* () { return { workspace: yield* checkout, version: "1" } })
  await planned(function* () {
    yield* CI.step("test", function* () {
      const { workspace } = yield* versioned
      yield* workspace.exec("npm test")
      yield* workspace.readFile("a.txt")
    })
  })
})

test("a workspace no checkout made is anyone's, in this run and the next", async () => {
  const root = CI.Workspace.local(process.cwd())
  const build = CI.step("build", function* () { return yield* root.exec("npm run build") })
  const lint = CI.step("lint", function* () { yield* root.exec("npm run lint") })
  for (const _ of ["first run", "second run"]) await planned(function* () { yield* build; yield* lint })
})

test("a checkout belongs to the step that runs it, whoever yielded the source", async () => {
  await planned(function* () {
    const source = yield* CI.Source
    yield* CI.step("from the workflow", function* () { yield* (yield* source.checkout()).exec("ls") })
    yield* CI.step("outer", function* () {
      const outer = yield* CI.Source
      yield* CI.step("inner", function* () { yield* (yield* outer.checkout()).exec("ls") })
    })
  })
})

test("the error names the step a workspace came from, and its folder: the code it shows runs", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-came-from-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "package.json"), "{}")
  const source = { checkout: Effect.sync(() => CI.Workspace.local(root)) }
  const build = CI.step("build", function* () {
    const workspace = yield* checkout
    yield* workspace.exec("mkdir -p dist && echo built > dist/a.txt")
    return workspace
  })
  const error = await CI.runPromise(CI.workflow("wrong", function* () {
    const workspace = yield* build
    yield* CI.step("check", function* () { yield* workspace.directory("dist").exec("cp a.txt ../copied.txt") })
  }), { output: "silent", source }).then(() => assert.fail("it ran"), (failure: Error) => failure.message)
  assert.match(error, /It came from the step "build"/)
  const code = error.match(/CI\.step\([^]*?\n {2}\}\)/)![0]
  rmSync(join(root, "dist"), { recursive: true })
  const check = new Function("CI", "build", `return ${code}`)(CI, build) as Effect.Effect<unknown, unknown, never>
  await CI.runPromise(CI.workflow("right", () => check), { output: "silent", source })
  assert.equal(readFileSync(join(root, "copied.txt"), "utf8"), "built\n")
})

test("when several steps gave the workflow the same workspace, the error names them all", async () => {
  const [build, lint] = ["build", "lint"].map(id => CI.step(id, function* () {
    const workspace = yield* checkout
    yield* workspace.exec(id)
    return workspace
  })) as [Effect.Effect<CI.Workspace, unknown, never>, Effect.Effect<CI.Workspace, unknown, never>]
  await assert.rejects(planned(function* () {
    const workspace = yield* build
    yield* lint
    yield* CI.step("test", function* () { yield* workspace.exec("ls dist") })
  }), /It came from "build" or "lint": yield the one whose files it needs:[^]*yield\* build \/\* or \*\/ lint\n/)
})
