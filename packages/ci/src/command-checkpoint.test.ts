import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as CI from "./index.ts"

test("reading a Node version needs no installer; a failed installation stops the script", async () => {
  const commands: string[] = []
  const workflow = CI.workflow("project node", () => CI.step("verify", function* () {
    const workspace = CI.Workspace.remote("project", "/app")
    assert.equal(yield* CI.Toolchain.resolveNode(workspace), "22.20.0")
    assert.deepEqual(commands, [])
    const node = yield* CI.Toolchain.node(workspace)
    return yield* node.exec("node --version")
  }))
  const options: CI.RunOptions = {
    output: "silent",
    workspaceFileSystem: {
      readFile: (_, path) => Effect.succeed(path === ".node-version" ? "22.20.0\n" : undefined),
      exists: () => Effect.succeed(false),
    },
    executor: { execute: ({ command }) => {
      commands.push(command)
      return Effect.succeed({ exitCode: 1, stdout: "", stderr: "installer unavailable" })
    } },
  }
  const { plan } = await CI.runPromise(workflow, { ...options, mode: "plan" })
  assert.deepEqual(commands, [])
  const planned = plan.nodes.flatMap(step => step.commands.map(command => command.command))
  assert.equal(planned.length, 2)
  const [install, verify] = planned
  assert.match(install!, /mise --yes install node@22\.20\.0$/)
  assert.match(verify!, /mise exec node@22\.20\.0 -- node --version$/)
  await assert.rejects(CI.runPromise(workflow, options), CI.CommandError)
  assert.deepEqual(commands, [install])
})

test("a host is told a step's shortest timeout, for a runtime with a shorter one of its own", async () => {
  const timeouts: Array<number | undefined> = []
  const run = CI.step("run", function* () {
    yield* CI.Workspace.local("/fixture").exec("node --test")
  })
  const executor: CI.CommandExecutor = { execute: ({ timeout }) => {
    timeouts.push(timeout)
    return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
  } }
  for (const step of [run, run.pipe(CI.timeout("30 minutes")), run.pipe(CI.timeout("30 minutes"), CI.timeout("20 minutes"))]) {
    const result = await CI.runPromise(CI.workflow("timeout", () => step), { output: "silent", executor })
    assert.equal(result.attempt.conclusion, "success")
  }
  assert.deepEqual(timeouts, [undefined, 1_800_000, 1_200_000])
})

test("a step that runs a workspace command without returning it never commits that workspace", async () => {
  // The hosted monorepo `test` step returned `workspace.exec(...)`. Committing
  // that post-test workspace snapshotted a VM nothing consumes, after the
  // command had already passed, and failed when the host was redeployed.
  // A step that only checks runs its command and returns nothing.
  const commits: string[] = []
  const install = CI.step("install", function* () {
    return yield* CI.Workspace.local("/fixture").exec("pnpm install --frozen-lockfile")
  })
  const test = CI.step("test", function* () {
    const workspace = yield* install
    yield* workspace.exec("node --test")
  }).pipe(CI.timeout("30 minutes"))

  const result = await CI.runPromise(CI.workflow("check result", () => test), {
    output: "silent",
    executor: { execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) },
    workspacePersistence: {
      commit: ({ stepId, workspace }) => Effect.sync(() => { commits.push(stepId); return workspace }),
      checkpoint: () => Effect.die("not used"), restore: () => Effect.die("not used"),
    },
  })

  assert.equal(result.attempt.conclusion, "success")
  assert.equal(result.value, undefined)
  assert.deepEqual(commits, ["install"])
})
