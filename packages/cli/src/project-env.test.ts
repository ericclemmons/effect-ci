import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { projectEnvironment } from "./project-env.ts"

test("automatic environment loading stops at the repo and honors local/directory precedence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "effect-ci-env-"))
  try {
    const root = join(directory, "repo")
    const nested = join(root, "src")
    await mkdir(join(root, ".git"), { recursive: true })
    await mkdir(nested)
    await writeFile(join(directory, ".env.local"), "OUTSIDE=must-not-load\n")
    await writeFile(join(root, ".env"), "VALUE=default\nEFFECT_CI_API_TOKEN=default\n")
    await writeFile(join(root, ".env.local"), "VALUE=local\nEFFECT_CI_API_TOKEN=local-token\nEFFECT_CI_PUBLIC_URL=https://fixture.invalid\n")
    assert.deepEqual(projectEnvironment(nested), {
      VALUE: "local", EFFECT_CI_API_TOKEN: "local-token", EFFECT_CI_PUBLIC_URL: "https://fixture.invalid",
      EFFECT_CI_REMOTE_TOKEN: "local-token", EFFECT_CI_REMOTE_URL: "https://fixture.invalid",
    })
    await writeFile(join(nested, ".env.local"), "VALUE=nested\n")
    assert.equal(projectEnvironment(nested).VALUE, "nested")
    // Exercise actual startup, including shell and explicit-file precedence.
    await writeFile(join(root, "package.json"), '{"type":"module"}')
    await mkdir(join(root, ".agents"), { recursive: true })
    const sdk = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
    await writeFile(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(sdk)}; export default CI.workflow(process.env.VALUE, function* () {});`)
    const bin = fileURLToPath(new URL("effect-ci.ts", import.meta.url))
    const run = (value?: string, explicit = false) => {
      const env = { ...process.env }
      delete env.VALUE
      if (value !== undefined) env.VALUE = value
      const result = spawnSync(process.execPath, [bin, "list", "--format=json", ...(explicit ? ["--env-file", ".env.explicit"] : [])], { cwd: nested, env, encoding: "utf8" })
      assert.equal(result.status, explicit ? 2 : 0, result.stderr)
      return explicit ? JSON.parse(result.stdout).error.message : JSON.parse(result.stdout).workflow
    }
    assert.equal(run(), "nested")
    assert.equal(run("shell"), "shell")
    await writeFile(join(nested, ".env.explicit"), "VALUE=explicit\n")
    // Workflow commands use this shell's environment; --env-file is for host commands.
    assert.equal(run("shell", true), "--env-file only applies to push, merge, doctor and oidc")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("every command sees CI=true, whatever the shell says; ci.ts itself runs as it did", async () => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-ci-variable-"))
  try {
    await writeFile(join(root, "package.json"), '{"type":"module"}')
    await mkdir(join(root, ".agents"), { recursive: true })
    const sdk = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
    await writeFile(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(sdk)}
export default CI.workflow("own", function* () { yield* CI.step("own " + process.env.CI, function* () { yield* CI.Workspace.local(".").exec('echo "command: $CI"') }) })`)
    const bin = fileURLToPath(new URL("effect-ci.ts", import.meta.url))
    for (const value of [undefined, "", "false"]) {
      const { CI: _own, ...env } = process.env
      const result = spawnSync(process.execPath, [bin, "run", "--force", "--format=text"], { cwd: root, env: { ...env, ...(value === undefined ? {} : { CI: value }) }, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout + result.stderr, /command: true/)
      assert.match(result.stdout + result.stderr, new RegExp(`own ${value ?? "undefined"}`))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("on a host, tools' telemetry is off in every command, unless the step sets it", async () => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-telemetry-"))
  try {
    await writeFile(join(root, "package.json"), '{"type":"module"}')
    await mkdir(join(root, ".agents"), { recursive: true })
    const sdk = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
    const say = (who: string) => `echo "${who}: $DO_NOT_TRACK,$ALCHEMY_TELEMETRY_DISABLED"`
    await writeFile(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(sdk)}
export default CI.workflow("x", function* () { const w = CI.Workspace.local(".")
  yield* w.exec(${JSON.stringify(say("command"))}); yield* w.exec(${JSON.stringify(`export DO_NOT_TRACK=0; ${say("step")}`)}) })`)
    const bin = fileURLToPath(new URL("effect-ci.ts", import.meta.url))
    const { DO_NOT_TRACK: _track, ALCHEMY_TELEMETRY_DISABLED: _alchemy, ...inherited } = process.env
    const run = (env: Readonly<Record<string, string>>) => {
      const result = spawnSync(process.execPath, [bin, "run", "--force", "--format=text"], { cwd: root, env: { ...inherited, AI_AGENT: "", ...env }, encoding: "utf8" })
      assert.equal(result.status, 0, result.stderr)
      return ["command", "step"].map(who => new RegExp(`${who}: (\\d?,\\d?)`).exec(result.stdout + result.stderr)?.[1])
    }
    assert.deepEqual(run({ EFFECT_CI_HOST_WORKSPACE: "1" }), ["1,1", "0,1"])
    assert.deepEqual(run({ EFFECT_CI_HOST_WORKSPACE: "1", DO_NOT_TRACK: "0" }), ["1,1", "0,1"], "not the image's: ci.ts says it")
    assert.deepEqual(run({}), [",", "0,"], "a laptop's commands get the laptop's own")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("on a host, a command gets the image's PATH, one constant list and nothing else", async () => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-step-environment-"))
  try {
    await writeFile(join(root, "package.json"), '{"type":"module"}')
    await mkdir(join(root, ".agents"), { recursive: true })
    const sdk = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
    await writeFile(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(sdk)}
export default CI.workflow("x", function* () { yield* CI.Workspace.local(".").exec("env | sort > env.txt") })`)
    const bin = fileURLToPath(new URL("effect-ci.ts", import.meta.url))
    const run = async (env: Readonly<Record<string, string>>) => {
      const result = spawnSync(process.execPath, [bin, "run", "--force", "--format=text"], { cwd: root, encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: process.env.HOME, EFFECT_CI_HOST_WORKSPACE: "1", ...env } })
      assert.equal(result.status, 0, result.stderr)
      // Not the shell's own, nor what names one trace.
      return (await readFile(join(root, "env.txt"), "utf8")).split("\n").filter(line => line && !/^(_|PWD|OLDPWD|SHLVL|__CF_USER_TEXT_ENCODING|FSPY_PAYLOAD)=/.test(line))
    }
    const plain = await run({})
    assert.ok(plain.includes("CI=true") && plain.includes("TZ=UTC") && plain.includes(`PATH=${process.env.PATH}`), plain.join("\n"))
    assert.deepEqual(await run({ API_URL: "https://image.example", NODE_ENV: "test", CLOUDFLARE_REGION: "x", GITHUB_REF: "refs/heads/x",
      LANG: "de_DE.UTF-8", TZ: "Asia/Tokyo", EFFECT_CI_IMAGE: "default", EFFECT_CI_HOST_NAME: "host" }), plain)
    // The task cache's address goes along: it belongs to this run alone.
    assert.deepEqual(await run({ VP_REMOTE_CACHE_URL: "http://cache.ci" }), [...plain, "VP_REMOTE_CACHE_URL=http://cache.ci"].sort())
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("on a host, CI.env gives a step what the host says about itself, and tells the host it was read", async () => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-plain-names-"))
  try {
    await writeFile(join(root, "package.json"), '{"type":"module"}')
    await mkdir(join(root, ".agents"), { recursive: true })
    const sdk = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
    const named = `import * as CI from ${JSON.stringify(sdk)}
const say = 'echo "saw: $EFFECT_CI_HOST_NAME,$EFFECT_CI_DEPLOY_ACCOUNT_ID"'
export default CI.workflow("x", function* () { yield* CI.step("named", function* () { yield* CI.env("EFFECT_CI_HOST_NAME"); yield* CI.Workspace.local(".").exec(say) }) })`
    await writeFile(join(root, ".agents/ci.ts"), named)
    const bin = fileURLToPath(new URL("effect-ci.ts", import.meta.url)), read = join(root, "read.json")
    const { EFFECT_CI_HOST_VARIABLES: _, ...inherited } = process.env
    const run = (env: Readonly<Record<string, string | undefined>>) => spawnSync(process.execPath, [bin, "run", "--force", "--format=text"], { cwd: root, encoding: "utf8",
      env: { ...inherited, AI_AGENT: "", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_NAME: "ci", EFFECT_CI_DEPLOY_ACCOUNT_ID: "account", EFFECT_CI_HOST_VARIABLES: read, ...env } })
    const listed = run({})
    assert.equal(listed.status, 0, listed.stderr)
    assert.match(listed.stdout + listed.stderr, /saw: ci,\n/)
    assert.deepEqual(JSON.parse(await readFile(read, "utf8")), ["EFFECT_CI_HOST_NAME"])
    await writeFile(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(sdk)}
export default CI.workflow("x", function* () { yield* CI.step("deploys", function* () { yield* CI.env("CLOUDFLARE_API_TOKEN"); yield* CI.Workspace.local(".").exec('echo "account: $CLOUDFLARE_ACCOUNT_ID"') }) })`)
    const deploys = run({ EFFECT_CI_ENV: "CLOUDFLARE_API_TOKEN", CLOUDFLARE_API_TOKEN: "made-up-token", CLOUDFLARE_ACCOUNT_ID: "0123" })
    assert.match(deploys.stdout + deploys.stderr, /account: 0123/)
    assert.deepEqual(JSON.parse(await readFile(read, "utf8")), ["CLOUDFLARE_ACCOUNT_ID"])
    await writeFile(join(root, ".agents/ci.ts"), named)
    const unset = run({ EFFECT_CI_HOST_NAME: undefined })
    assert.notEqual(unset.status, 0)
    assert.match(unset.stdout + unset.stderr, /EFFECT_CI_HOST_NAME isn't set/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
