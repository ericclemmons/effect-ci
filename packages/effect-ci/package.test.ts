// Runs after `node build.ts`: the published layout must be self-contained.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { builtinModules } from "node:module"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { buildSync } from "esbuild"
import { fileURLToPath } from "node:url"
import { pack } from "./pack.ts"

const root = fileURLToPath(new URL(".", import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)])

test("bin and every export point at built JavaScript and declarations", () => {
  assert.equal(manifest.bin.ci, manifest.bin["effect-ci"])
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
    assert.doesNotMatch(source, /(?:from|import\()\s*["']@effect-ci\/(?!ci["'/])/, file)
    if (file.endsWith(".d.ts")) {
      assert.doesNotMatch(source, /from\s+"\.{1,2}\/[^"]+\.ts"/, `${file} must import .js specifiers`)
      continue
    }
    if (!file.endsWith(".js")) continue
    // esbuild parses it: code that Alchemy carries as text isn't taken for an import.
    const { metafile } = buildSync({ entryPoints: [file], bundle: true, write: false, metafile: true, external: ["*"], platform: "node", format: "esm", logLevel: "silent" })
    for (const { path: specifier, kind } of Object.values(metafile.inputs).flatMap(input => input.imports)) {
      // A CommonJS package inside asks for an optional one (`require`) that its caller does without, and Alchemy for
      // `cloudflare:workers` only in a Worker.
      if (/^(\.|cloudflare:)/.test(specifier) || kind === "require-call" || builtinModules.includes(specifier.replace(/^node:/, ""))) continue
      // The SDK loader names both SDK specifiers; they resolve to this package.
      if (/^(effect-ci|@effect-ci\/ci)(\/|$)/.test(specifier!)) continue
      const name = specifier!.startsWith("@") ? specifier!.split("/").slice(0, 2).join("/") : specifier!.split("/")[0]!
      assert.ok(allowed.has(name), `${file} imports undeclared ${specifier}`)
    }
  }
})

test("npm gets the dependencies package.json lists", () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-package-"))
  // dist is built already.
  process.env.pnpm_config_ignore_scripts = "true"
  try {
    const published = JSON.parse(execFileSync("tar", ["-xzOf", pack(directory), "package/package.json"], { encoding: "utf8" }))
    assert.deepEqual([published.dependencies, published.optionalDependencies], [manifest.dependencies, manifest.optionalDependencies])
  } finally {
    delete process.env.pnpm_config_ignore_scripts
    rmSync(directory, { recursive: true, force: true })
  }
})

// The tarball, installed as in a host's Container, under the real tracer and the host's own command. No tracer starts inside
// another one: where CI traces this file, examples.yml runs this test on its own.
test("the installed package finds its helper, and a check whose steps share a folder is reused after a README change", { timeout: 600_000, skip: !!process.env.EFFECT_CI_TRACED && "traced already" }, () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-installed-"))
  // dist is built already.
  process.env.pnpm_config_ignore_scripts = "true"
  try {
    const { NODE_TEST_CONTEXT: _, ...env } = process.env, file = pack(directory), linux = process.platform === "linux"
    // On a Mac not --global: Vite+'s npm would point the user's own `effect-ci` here.
    execFileSync("npm", ["install", ...(linux ? ["--global"] : []), "--prefix", directory, "--no-fund", "--no-audit", "--loglevel=error", file], { stdio: ["ignore", "ignore", "inherit"], env })
    const bin = join(directory, linux ? "bin" : "node_modules/.bin")
    assert.ok(existsSync(join(bin, "effect-ci")))
    const output = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern=share a folder is reused", join(root, "../cloudflare/src/host-variables.test.ts")],
      { encoding: "utf8", env: { ...env, EFFECT_CI_INSTALLED: bin } })
    assert.match(output, /^ok \d+ - a check whose steps share a folder is reused[^#]*$/m, output)
  } finally {
    delete process.env.pnpm_config_ignore_scripts
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the built CLI checks the Node.js version before it links anything that needs Node.js 22.15", () => {
  // Node.js links every static import before running any code: an export missing from an older
  // Node.js (node:module registerHooks) fails there, and the version check would never print.
  const bin = join(root, manifest.bin["effect-ci"]), seen = new Set<string>(), queue = [bin]
  for (let file = queue.shift(); file; file = queue.shift()) {
    if (seen.has(file)) continue
    seen.add(file)
    const text = readFileSync(file, "utf8")
    assert.doesNotMatch(text, /registerHooks/, `${file} is linked before the version check`)
    // Static imports only (`import … from "./x.js"`, `import "./x.js"`), not `import("./x.js")`.
    for (const [, path] of text.matchAll(/^\s*import\s*(?:[^"'()]*?\s*from\s*)?["'](\.{1,2}\/[^"']+)["']/gm))
      queue.push(join(file, "..", path!))
  }
  assert.ok(seen.size >= 1)
})

test("the built CLI starts and lists login", () => {
  const output = execFileSync(process.execPath, [join(root, manifest.bin["effect-ci"]), "--help"],
    { cwd: root, encoding: "utf8", env: { ...process.env, AI_AGENT: "" } })
  assert.match(output, /ci login \[url\]/)
  assert.match(output, /Deploy or update your Effect CI host on Cloudflare \(after cf auth login\)\n/)
})

test("the package ships a standalone Worker bundle without workspace imports", () => {
  const worker = join(root, "host", "index.js")
  execFileSync(process.execPath, ["--check", worker], { stdio: "pipe" })
  // esbuild parses the bundle, so code it carries as text (the plan sandbox's SDK) isn't taken for an import.
  const { metafile } = buildSync({ entryPoints: [worker], bundle: true, write: false, metafile: true, external: ["*"], format: "esm", logLevel: "silent" })
  const imports = Object.values(metafile.inputs).flatMap(input => input.imports.map(entry => entry.original ?? entry.path))
  assert.ok(imports.length > 0, "the bundle imports cloudflare: and node: modules")
  for (const specifier of imports) {
    assert.ok(specifier.startsWith("cloudflare:") || specifier.startsWith("node:"), `unbundled Worker import: ${specifier}`)
  }
})

test("the built CLI documents setup", () => {
  const output = execFileSync(process.execPath, [join(root, manifest.bin["effect-ci"]), "setup", "--help"],
    { cwd: root, encoding: "utf8", env: { ...process.env, AI_AGENT: "" } })
  assert.match(output, /--plan/)
  assert.match(output, /Prerequisite: cf auth login/)
  assert.doesNotMatch(output, /Alchemy|ALCHEMY/)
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
