// A project with a fake installed effect-ci, and the deferral behavior any
// effect-ci bin (the source CLI or the built package) must show against it.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const fakeBin = `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), local: process.env.EFFECT_CI_LOCAL ?? null, cwd: process.cwd() }))
const exit = process.argv.find(arg => arg.startsWith("--exit="))
process.exit(exit ? Number(exit.slice(7)) : 0)
`

export const assertDefersToLocalCli = (bin: string, version: string) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-local-")))
  try {
    const project = join(scratch, "project")
    const installed = join(project, "node_modules", "effect-ci")
    const nested = join(project, "src", "deep")
    mkdirSync(installed, { recursive: true })
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "fixture", private: true, devDependencies: { "effect-ci": "9.9.9" } }))
    writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "effect-ci", version: "9.9.9-local", bin: { "effect-ci": "bin.js" } }))
    writeFileSync(join(installed, "bin.js"), fakeBin, { mode: 0o755 })
    const outside = join(scratch, "outside")
    mkdirSync(outside)

    const environment: NodeJS.ProcessEnv = { ...process.env, AI_AGENT: "" }
    delete environment.EFFECT_CI_LOCAL
    delete environment.EFFECT_CI_NO_LOCAL
    const run = (args: ReadonlyArray<string>, cwd = nested, extra: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", env: { ...environment, ...extra } })

    // Defers from anywhere under the project, with the same argv, and passes its exit code through.
    const deferred = run(["run", "build", "--exit=7"])
    assert.equal(deferred.status, 7, deferred.stderr)
    assert.deepEqual(JSON.parse(deferred.stdout), { argv: ["run", "build", "--exit=7"], local: "1", cwd: nested })
    assert.equal(deferred.stderr, "")
    assert.equal(run(["plan"]).status, 0)

    // -v names the CLI that runs; --version is answered by the project's CLI.
    const verbose = run(["--version", "-v"])
    assert.equal(verbose.status, 0, verbose.stderr)
    assert.deepEqual(JSON.parse(verbose.stdout).argv, ["--version", "-v"])
    assert.match(verbose.stderr, new RegExp(`^effect-ci: using the project's effect-ci 9\\.9\\.9-local at ${installed.replaceAll(".", "\\.")} \\(deferred from effect-ci ${version.replaceAll(".", "\\.")} at .+\\)\\n$`))

    // Loop guard: a CLI that was deferred to runs itself.
    const guarded = run(["--version", "--format=text"], nested, { EFFECT_CI_LOCAL: "1" })
    assert.equal(guarded.status, 0, guarded.stderr)
    assert.equal(guarded.stdout, `${version}\n`)

    // Host management uses the global (latest) CLI.
    const setup = run(["setup", "--help"])
    assert.equal(setup.status, 0, setup.stderr)
    assert.match(setup.stdout, /Deploy the Worker, Workflows, container and Access resources with Alchemy/)

    // Opting out, by flag (which is not passed on) or environment.
    for (const [args, extra] of [[["--no-local", "--version", "--format=text"], {}], [["--version", "--format=text"], { EFFECT_CI_NO_LOCAL: "1" }]] as const) {
      const own = run(args, nested, extra)
      assert.equal(own.status, 0, own.stderr)
      assert.equal(own.stdout, `${version}\n`)
    }

    // No project effect-ci: the running CLI, and -v says so.
    const alone = run(["--version", "-v", "--format=text"], outside)
    assert.equal(alone.status, 0, alone.stderr)
    assert.equal(alone.stdout, `${version}\n`)
    assert.match(alone.stderr, new RegExp(`^effect-ci: using effect-ci ${version.replaceAll(".", "\\.")} at `))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
