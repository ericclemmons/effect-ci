// Runs after `node build.ts`: the published layout must be self-contained.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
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
