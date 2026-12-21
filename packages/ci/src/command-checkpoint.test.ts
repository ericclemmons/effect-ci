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

test("a command checkpoint keeps the step deadline without a long-running action checkpoint", async () => {
  let actions = 0
  const commands: CI.WorkflowStepConfig[] = []
  const check = CI.step("test", function* () {
    yield* CI.Workspace.local("/fixture").exec("node --test")
  }, { timeout: "30 minutes", checkpoint: "command" })

  const result = await CI.runPromise(CI.workflow("command checkpoint", () => check), {
    output: "silent",
    actionExecutor: {
      execute: () => {
        actions++
        return Effect.die("command-checkpoint checks must not use an outer action checkpoint")
      },
    },
    executor: {
      handlesStepOptions: true,
      execute: ({ options }) => {
        commands.push(options)
        return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
      },
    },
  })

  assert.equal(result.attempt.conclusion, "success")
  assert.equal(actions, 0)
  assert.deepEqual(commands, [{ timeout: "30 minutes" }])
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
  }, { timeout: "30 minutes", checkpoint: "command" })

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
