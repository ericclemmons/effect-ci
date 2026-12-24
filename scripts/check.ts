// `pnpm check`: the repository's static checks, at once. Each prints its output as one block
// when it ends, and the check fails when any of them does.
//
// Type checking happens once: scripts/lint.ts checks every file's types and lints it in the same pass, so the
// packages' own `tsc --noEmit` (their `check` scripts, for working in one package) isn't repeated here.
import { spawn } from "node:child_process"
import { packageBuild } from "./machine-slots.ts"

// TypeScript in Rust: the same errors as tsc, sooner. Only for checks without Effect's rules, which it doesn't have;
// scripts/lint.test.ts fails if Oxlint ever picks it over the checker that has them.
const tsrs = "packages/effect-ci/node_modules/.bin/tsrs"

const tasks: ReadonlyArray<readonly [name: string, command: string]> = [
  ["types and lint", "pnpm run prepare && node scripts/lint.ts && node --test scripts/lint.test.ts"],
  // The publish runs these too. The CLI's compiles host files that lint.ts checks with the host's own types only.
  ["published packages' types", ["cli", "ci", "cloudflare-dynamic-worker", "effect-ci"].map(name => `${tsrs} -p packages/${name}/tsconfig.json --noEmit`).join(" && ")],
  ["docs", "pnpm --filter @effect-ci/docs check"],
  ["effect-ci package", "cd packages/effect-ci && node build.ts && node --test package.test.ts"],
  ["repo browser", `${tsrs} -p apps/effect-ci/repo-browser/tsconfig.json`],
  // A standalone starter outside the workspace, so lint.ts skips it.
  ["vite-react-cloudflare", "node node_modules/typescript/bin/tsc -p examples/vite-react-cloudflare/tsconfig.json --noEmit"],
  ["demo", "pnpm --filter effect-ci-demo check"],
  ["scripts", "node --test scripts/example-ergonomics.test.ts scripts/cf-only.test.ts scripts/temp-cleanup.test.ts"],
  // The publish runs these too. They start effect-ci's tracer, which can't run inside another trace: where CI
  // traces this check, its test steps run them (scripts/test.ts).
  ...(process.env.EFFECT_CI_TRACED ? [] : [["CLI tests", "pnpm --filter @effect-ci/cli test"] as const]),
]

// The tutorial test packs the package this one builds, on the same machine when a GitHub runner runs both.
const run = async (task: readonly [string, string]) => {
  if (task[0] !== "effect-ci package") return runTask(task)
  const release = await packageBuild()
  try { return await runTask(task) } finally { release() }
}

const runTask = ([name, command]: readonly [string, string]) => new Promise<boolean>((resolve) => {
  const started = Date.now()
  const child = spawn(command, { shell: true, stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stderr.on("data", chunk => { output += chunk })
  child.on("close", status => {
    const seconds = ((Date.now() - started) / 1000).toFixed(1)
    process.stdout.write(`── ${name}: ${status === 0 ? "passed" : `failed (${status})`} in ${seconds} s\n${status === 0 ? "" : output}`)
    resolve(status === 0)
  })
})

// The host's own install leaves the plan sandbox's SDK out, and several of these read it.
if (!(await runTask(["plan sandbox SDK", "node apps/effect-ci/scripts/plan-sdk.mjs"]))) process.exit(1)
const results = await Promise.all(tasks.map(run))
if (results.includes(false)) process.exitCode = 1
