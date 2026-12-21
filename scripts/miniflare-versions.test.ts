// pnpm-workspace.yaml forces one miniflare on every cf and Cloudflare Vite plugin. When one of them
// imports something that miniflare doesn't export, `cf deploy` or `vite dev` crashes at startup, but
// only in the packages on that version. This finds it on the push instead.
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const store = fileURLToPath(new URL("../node_modules/.pnpm", import.meta.url))
const lockfile = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8")

const importsOf = (directory: string): ReadonlyArray<string> => readdirSync(directory, { recursive: true, encoding: "utf8" })
  .filter(path => /\.m?js$/.test(path))
  .flatMap(path => [...readFileSync(join(directory, path), "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*["']miniflare["']/g)])
  .flatMap(match => match[1]!.split(",").map(name => name.trim().split(/\s+as\s+/)[0]!)).filter(Boolean)

test("every cf and Cloudflare Vite plugin can load the miniflare it gets", () => {
  let checked = 0
  for (const entry of readdirSync(store)) {
    const name = /^(cf|@cloudflare\+vite-plugin)@([^_(]+)/.exec(entry)
    // A store can hold versions an earlier install left behind.
    if (!name || !lockfile.includes(`${name[1]!.replace("+", "/")}@${name[2]}`)) continue
    const modules = join(store, entry, "node_modules")
    const own = join(modules, name[1]!.replace("+", "/"))
    if (!existsSync(join(own, "dist")) || !existsSync(join(modules, "miniflare"))) continue
    const exported = createRequire(join(own, "package.json"))("miniflare") as Record<string, unknown>
    const missing = [...new Set(importsOf(join(own, "dist")))].filter(item => !(item in exported))
    assert.deepEqual(missing, [], `${name[1]}@${name[2]} imports names its miniflare lacks: fix the overrides in pnpm-workspace.yaml`)
    checked++
  }
  assert.ok(checked >= 2, "found no cf or Vite plugin to check")
})
