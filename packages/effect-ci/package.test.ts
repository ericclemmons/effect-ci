// Runs after `node build.ts`: the published layout must be self-contained.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL(".", import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)])

test("bin and every export point at built JavaScript and declarations", () => {
  const bin = join(root, manifest.bin["effect-ci"])
  assert.match(readFileSync(bin, "utf8"), /^#!\/usr\/bin\/env node\n/)
  for (const [path, target] of Object.entries(manifest.exports as Record<string, string | Record<string, string>>)) {
    for (const file of typeof target === "string" ? [target] : Object.values(target)) {
      assert.ok(existsSync(join(root, file)), `${path} → ${file}`)
      assert.doesNotMatch(file, /(?<!\.d)\.ts$/, `${path} must not point at TypeScript source`)
    }
  }
})

test("dist inlines workspace packages and keeps npm dependencies external", () => {
  const allowed = new Set([...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)])
  for (const file of files(join(root, "dist"))) {
    const source = readFileSync(file, "utf8")
    assert.doesNotMatch(source, /(?:from|import\()\s*["']@effect-ci-testbed\/(?!ci["'/])/, file)
    if (file.endsWith(".d.ts")) {
      assert.doesNotMatch(source, /from\s+"\.{1,2}\/[^"]+\.ts"/, `${file} must import .js specifiers`)
      continue
    }
    for (const [, specifier] of source.matchAll(/(?:\bfrom|\bimport\()\s*"([@\w.][\w@./:-]*)"/g)) {
      if (specifier!.startsWith(".") || specifier!.startsWith("node:")) continue
      // The SDK loader names both SDK specifiers; they resolve to this package.
      if (/^(effect-ci|@effect-ci-testbed\/ci)(\/|$)/.test(specifier!)) continue
      const name = specifier!.startsWith("@") ? specifier!.split("/").slice(0, 2).join("/") : specifier!.split("/")[0]!
      assert.ok(allowed.has(name), `${file} imports undeclared ${specifier}`)
    }
  }
})

test("the built CLI starts and lists login", () => {
  const output = execFileSync(process.execPath, [join(root, manifest.bin["effect-ci"]), "--help"],
    { cwd: root, encoding: "utf8", env: { ...process.env, AI_AGENT: "" } })
  assert.match(output, /effect-ci login \[url\]/)
})

test("setup renders the same Build Output that cf build makes for those settings", async () => {
  const { hostProfile } = await import("../../apps/effect-ci/host-profile.ts")
  const { renderBuildOutput } = await import("../cli/src/setup.ts")
  const { mkdtempSync, rmSync, cpSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const app = join(root, "..", "..", "apps", "effect-ci")
  const settings = { EFFECT_CI_PROFILE: "standalone", EFFECT_CI_WORKER_NAME: "effect-ci-render-test", EFFECT_CI_INSTANCE_TYPE: "standard-3",
    EFFECT_CI_MAX_RUNS: "5", EFFECT_CI_WORKSPACE_IMAGE: "registry.cloudflare.com/0123/workspace@sha256:abc", CLOUDFLARE_ACCOUNT_ID: "0123" }
  const profile = hostProfile(settings)
  assert.equal(profile.profile, "standalone")
  if (profile.profile !== "standalone") return
  const scratch = mkdtempSync(join(tmpdir(), "effect-ci-render-"))
  try {
    renderBuildOutput(join(root, "host"), join(scratch, "rendered"), profile, { cliVersion: manifest.version, accountId: "0123" })
    // Build into a copy of the output directory so the packaged template stays put.
    const saved = join(scratch, "saved")
    cpSync(join(app, ".cloudflare", "output"), saved, { recursive: true })
    execFileSync(join(app, "node_modules", ".bin", "cf"), ["build"], { cwd: app, env: { ...process.env, ...settings }, stdio: "ignore" })
    const built = join(app, ".cloudflare", "output", "v1")
    const read = (base: string) => Object.fromEntries(files(base).filter(file => !file.endsWith(".map"))
      .map(file => [file.slice(base.length), file.endsWith(".json") ? JSON.parse(readFileSync(file, "utf8")) : readFileSync(file, "utf8")]))
    const expected = read(built)
    // The CLI version comes from the installed package, not the source tree.
    expected["/workers/default/worker.config.json"].env.EFFECT_CI_CLI_VERSION.value = manifest.version
    assert.deepEqual(read(join(scratch, "rendered")), expected)
    rmSync(join(app, ".cloudflare", "output"), { recursive: true, force: true })
    cpSync(saved, join(app, ".cloudflare", "output"), { recursive: true })
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test("the built CLI documents setup", () => {
  const output = execFileSync(process.execPath, [join(root, manifest.bin["effect-ci"]), "setup", "--help"],
    { cwd: root, encoding: "utf8", env: { ...process.env, AI_AGENT: "" } })
  assert.match(output, /effect-ci setup --remove/)
  assert.match(output, /cf auth login/)
})

test("the built CLI prints this package's version", () => {
  const output = execFileSync(process.execPath, [join(root, manifest.bin["effect-ci"]), "--version", "--format=text"],
    { cwd: root, encoding: "utf8", env: { ...process.env, AI_AGENT: "" } })
  assert.equal(output, `${manifest.version}\n`)
})

test("the built CLI defers to a project's own installed effect-ci", async () => {
  const { assertDefersToLocalCli } = await import("../cli/src/local-cli.fixture.ts")
  assertDefersToLocalCli(join(root, manifest.bin["effect-ci"]), manifest.version)
})

test("the package ships an executable trace binary for each supported platform", () => {
  assert.ok(manifest.files.includes("trace"))
  for (const platform of ["darwin-arm64", "linux-x64"]) {
    const binary = join(root, "trace", platform, "effect-ci-trace")
    assert.ok(existsSync(binary), binary)
    assert.ok(statSync(binary).mode & 0o111, `${binary} must be executable`)
  }
})
