import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { resolve } from "node:path"
import { readFileSync } from "node:fs"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { build } from "../examples/node-pnpm/.agents/ci/actions.ts"

const cli = (args: string[]) => {
  const result = spawnSync(process.execPath, ["packages/cli/src/effect-ci.ts", "--workflow",
    "examples/node-pnpm/.agents/ci.ts", ...args, "--format=json"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test("transport-cache recipes explicitly select their digest-resolved configured image", () => {
  for (const recipe of ["vite-plus-cache", "turborepo-cache", "cache-policy", "package-manager-cache"]) {
    const worker = readFileSync(new URL(`../examples/${recipe}/src/worker.ts`, import.meta.url), "utf8")
    const config = readFileSync(new URL(`../examples/${recipe}/cloudflare.config.ts`, import.meta.url), "utf8")
    assert.match(config, /images:\s*\{\s*workspace:\s*\{\s*dockerfile:/, recipe)
    assert.match(worker, /container:\s*\{\s*image:\s*"workspace"\s*\}/, recipe)
  }
})

test("root recipe shortcuts execute or plan rather than silently printing help", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const entries = Object.entries(scripts).filter(([name]) => name.startsWith("ci:"))
  assert.ok(entries.length >= 8)
  for (const [name, command] of entries) assert.match(String(command), /\beffect-ci\b.*\b(?:run|plan)\b/, name)
})

for (const recipe of ["customize-container", "ordered-deploy", "d1-migration"]) {
  test(`${recipe} runs the group only for PRs, main pushes and manual runs`, async () => {
    const { default: workflow } = await import(`../examples/${recipe}/.agents/ci.ts`)
    for (const [event, runs] of [
      [{ _tag: "PullRequest", raw: { provider: "github" } }, true],
      [{ _tag: "Dispatch", raw: { provider: "github" } }, true],
      [{ _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/main" }, true],
      [{ _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/topic" }, false],
      [{ _tag: "Push", raw: { provider: "github" }, ref: "refs/tags/main" }, false],
      [{ _tag: "Other", name: "release", raw: { provider: "github" }, ref: "refs/heads/main" }, false],
    ] as const) {
      const commands: string[] = []
      await CI.runPromise(workflow, {
        output: "silent", event,
        source: { checkout: Effect.sync(() => CI.Workspace.local(resolve("examples", recipe))) },
        executor: { execute: request => {
          commands.push(request.command)
          return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
        } },
      })
      assert.equal(commands.length > 0, runs, JSON.stringify(event))
    }
  })
}

test("workers-deploy checks every push and pull request, and deploys only a push to main", async () => {
  const { default: workflow } = await import("../examples/workers-deploy/.agents/ci.ts")
  const github = { provider: "github" } as const, checks = ["npm run build", "npm run lint", "npm test"]
  for (const [event, expected] of [
    [{ _tag: "Push", raw: github, ref: "refs/heads/main", branch: "main" }, [...checks, "npm run deploy", "npm run smoke"]],
    [{ _tag: "Push", raw: github, ref: "refs/heads/topic", branch: "topic" }, checks],
    [{ _tag: "Push", raw: github, ref: "refs/tags/main" }, checks],
    [{ _tag: "PullRequest", raw: github, ref: "refs/heads/main", branch: "main" }, checks],
    [{ _tag: "MergeQueue", raw: github, base: "main" }, checks],
    [{ _tag: "Schedule", raw: github, ref: "refs/heads/main", branch: "main" }, checks],
    [{ _tag: "Dispatch", raw: github, ref: "refs/heads/main", branch: "main" }, []],
  ] as const) {
    const commands: string[] = []
    await CI.runPromise(workflow, {
      output: "silent", event, secrets: { allowEnv: ["CLOUDFLARE_API_TOKEN"], resolve: () => Effect.succeed(Redacted.make("fixture")) },
      source: { checkout: Effect.sync(() => CI.Workspace.local(resolve("examples/workers-deploy"))) },
      executor: { supportsEnv: true, execute: request => {
        commands.push(request.command)
        return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
      } },
    })
    assert.deepEqual(commands.filter(command => command !== "npm ci").sort(), [...expected].sort(), JSON.stringify(event))
    if (expected.length > 3) assert.deepEqual(commands.slice(-2), ["npm run deploy", "npm run smoke"])
  }
})

test("the pnpm recipe exposes useful goals, not its internal setup", () => {
  const result = cli(["list"])
  assert.deepEqual(result.targets.map((target: { name: string } | string) => typeof target === "string" ? target : target.name).sort(),
    ["build", "lint", "test"])
})

test("pnpm runs one install and stops at the first failed script", async () => {
  for (const failed of ["test", "lint"]) {
    const commands: string[] = []
    const run = () => CI.runPromise(CI.workflow("recipe-goals", function* () { yield* build }), {
      output: "silent",
      source: { checkout: Effect.sync(() => CI.Workspace.local(resolve("examples/node-pnpm"))) },
      executor: { execute: request => {
        commands.push(request.command)
        return Effect.succeed({ exitCode: new RegExp(`(?:run|pnpm) ["']?${failed}["']?$`).test(request.command) ? 1 : 0, stdout: "", stderr: "" })
      } },
    })
    await assert.rejects(run())
    assert.deepEqual(commands, [
      "pnpm install --ignore-workspace --frozen-lockfile", "pnpm lint",
      ...(failed === "test" ? ["pnpm test"] : []),
    ])
  }
})

test("selected recipe goals own validation; callers never need the default workflow's ordering", () => {
  for (const targets of [["test"], ["build"], ["test", "build"]]) {
    const result = cli(["plan", ...targets])
    const nodes = result.plan.nodes as { id: string; dependencies: string[]; optional: boolean }[]
    for (const id of ["checkout", "install", "lint", "test"])
      assert.equal(nodes.filter(node => node.id === id).length, 1, `${targets}: ${id}`)
    assert.ok(nodes.every(node => !node.optional))
    assert.ok(nodes.find(node => node.id === "test")!.dependencies.includes("lint"))
    if (targets.includes("build")) assert.ok(nodes.find(node => node.id === "build")!.dependencies.includes("test"))
    else assert.ok(!nodes.some(node => node.id === "build"))
  }
})
