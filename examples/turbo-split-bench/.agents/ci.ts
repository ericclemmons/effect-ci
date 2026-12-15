import * as CI from "@effect-ci/ci"
import { makeSnapshotRunner } from "@effect-ci/local-container/snapshots"
import * as Effect from "effect/Effect"

export const local = ({ root }: { readonly root: string }) =>
  makeSnapshotRunner({ root, paths: ["scripts", "app"] })

/** How the same generated monorepo's Turbo graph runs. */
export type Mode =
  /** Plain `turbo run` in one action: one machine, Turbo's own scheduler. */
  | "single"
  /** The shipped `turbo.tags("ci")`: one action (Container) per Turbo task. */
  | "split"
  /** One action per Turbo task, outputs moved through a Turbo remote cache. */
  | "split-remote-cache"
  /** The same, with each task a `CI.check`: it returns no workspace to snapshot. */
  | "split-remote-cache-check"

export interface BenchOptions {
  readonly mode: Mode
  readonly packages: number
  readonly modules: number
  /** Turbo remote cache (`TURBO_API`) for `split-remote-cache`. */
  readonly cacheUrl?: string
  /** Remote cache namespace; a new one per run means every run starts empty. */
  readonly team?: string
}

const turbo = "TURBO_TELEMETRY_DISABLED=1 node node_modules/turbo/bin/turbo"
const tasks = "build test typecheck"

export const benchWorkflow = (options: BenchOptions) => {
  if (!Number.isInteger(options.packages) || !Number.isInteger(options.modules)) throw Error("Invalid bench size")
  const checkout = CI.action("checkout", function* () {
    const source = yield* CI.Source
    return function* () {
      return yield* source.checkout()
    }
  })
  // Generation is deterministic (seeded), so every mode builds the same files.
  const install = CI.action("install", function* () {
    const workspace = yield* checkout()
    return () => workspace.exec(
      `node scripts/generate.mjs --out app --packages ${options.packages} --modules ${options.modules} && ` +
      "cd app && npm install --no-audit --no-fund --loglevel=error", { cache: false })
  })

  if (options.mode === "single") {
    return CI.workflow(`turbo-split-bench-single`, function* () {
      return yield* CI.action("turbo run", function* () {
        const workspace = yield* install()
        return () => workspace.directory("app").exec(
          // Only the analysis reaches stdout: hosts keep the first kilobyte of output.
          `${turbo} run ${tasks} --cache=local:rw --cache-dir=.effect-ci/turbo/cache --summarize > turbo.log 2>&1 ` +
          "|| { tail -c 4000 turbo.log; exit 1; }; node ../scripts/analyze.mjs .turbo/runs/*.json --json", { cache: false })
      })()
    })
  }

  if (options.mode === "split") {
    return CI.workflow(`turbo-split-bench-split`, function* () {
      return yield* CI.action("Turbo CI", function* () {
        const workspace = yield* install()
        const toolchain = yield* CI.Toolchain.turbo(workspace.directory("app"))
        return () => toolchain.tags("ci")
      })()
    })
  }

  // Same per-task split as turbo.tags, but each task's prerequisites arrive
  // through Turbo's own remote cache instead of the adapter's inline manifest.
  const { cacheUrl, team } = options
  if (!cacheUrl || !team || !/^[a-z0-9-]{1,64}$/.test(team)) throw Error("split-remote-cache needs cacheUrl and team")
  const remote = `TURBO_API=${cacheUrl} TURBO_TEAM=${team} TURBO_TOKEN=bench ${turbo}`
  return CI.workflow(`turbo-split-bench-remote`, function* () {
    const plan = CI.action("turbo plan", function* () {
      const workspace = yield* install()
      return () => workspace.directory("app").exec(
        `${turbo} run ${tasks} --dry=json > .turbo-plan.json && node -e '` +
        `const p=require("./.turbo-plan.json");require("fs").writeFileSync(".turbo-graph.json",` +
        `JSON.stringify(p.tasks.map(t=>[t.taskId,t.dependencies])))'`, { cache: false })
    })
    return yield* Effect.gen(function* () {
      const planned = yield* plan()
      if ((yield* CI.executionMode) === "plan") return planned
      const body = yield* planned.readFile(".turbo-graph.json")
      if (!body) return yield* Effect.fail(Error("Turbo did not produce a task graph"))
      const graph = new Map(JSON.parse(body) as Array<[string, Array<string>]>)
      type Task = () => Effect.Effect<unknown, unknown, any>
      const factories = new Map<string, Task>()
      const factory = (id: string): Task => {
        const existing = factories.get(id)
        if (existing) return existing
        const parents: Array<Task> = graph.get(id)!.map(factory)
        // Turbo restores every prerequisite from the remote cache (they ran
        // before this action started), runs this task, then uploads it.
        const command = `${remote} run ${id} --cache=local:rw,remote:rw --output-logs=errors-only`
        const run: Task = options.mode === "split-remote-cache-check"
          // Dependents read the remote cache, never this workspace.
          ? CI.check(`task:${id}`, function* () {
            yield* CI.all(parents.map(parent => parent()), { concurrency: "unbounded", discard: true })
            return () => Effect.asVoid(planned.exec(command, { cache: false }))
          })
          : CI.action(`task:${id}`, function* () {
            yield* CI.all(parents.map(parent => parent()), { concurrency: "unbounded", discard: true })
            return () => planned.exec(command, { cache: false })
          })
        factories.set(id, run)
        return run
      }
      const dependencies = new Set([...graph.values()].flat())
      const sinks = [...graph.keys()].filter(id => !dependencies.has(id))
      // Independent tasks run together, as Turbo would schedule them.
      yield* CI.all(sinks.map(id => factory(id)()), { concurrency: "unbounded", discard: true })
      return planned
    })
  })
}

// `effect-ci run` locally: BENCH_MODE=single|split, BENCH_PACKAGES, BENCH_MODULES.
export default benchWorkflow({
  mode: (process.env.BENCH_MODE as Mode | undefined) ?? "single",
  packages: Number(process.env.BENCH_PACKAGES ?? 40),
  modules: Number(process.env.BENCH_MODULES ?? 12),
  ...(process.env.BENCH_CACHE_URL ? { cacheUrl: process.env.BENCH_CACHE_URL, team: process.env.BENCH_TEAM ?? "local" } : {}),
})
