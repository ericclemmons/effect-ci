// What a build must have written, and only that, for its files to be kept, and how they are put back.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test, { type TestContext } from "node:test"
import { packBuild, unpackBuild } from "./kept-build.ts"
import type { RawTrace } from "./trace.ts"

const write = (root: string, files: Readonly<Record<string, string>>) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) } }
/** A checkout with what the `install` left, and what `build` did to it, packed. */
const packed = async (t: TestContext, { install = () => {}, build, trace = {}, returned = "[]" as string | undefined }: { readonly install?: (root: string) => void; readonly build: (root: string) => void; readonly trace?: Partial<RawTrace>; readonly returned?: string | undefined }) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-kept-build-"))), root = join(folder, "app"), other = join(folder, "other"), to = join(folder, "pack")
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim()
  write(root, { ".gitignore": "node_modules\n.effect-ci\ndist\n.husky/_\n", "app.txt": "one", "old.txt": "old" })
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "c")
  execFileSync("git", ["clone", "-q", root, other])
  install(root); install(other)
  await new Promise(resolve => setTimeout(resolve, 20))
  const paths = git("ls-files", "--others", "--directory").split("\n").filter(Boolean)
  writeFileSync(join(folder, "before"), "")
  await new Promise(resolve => setTimeout(resolve, 20))
  build(root)
  const result = packBuild({ root, commit: git("rev-parse", "HEAD"), returned, to, before: { paths, at: statSync(join(folder, "before")).mtimeMs },
    trace: { exitCode: 0, incomplete: null, reads: [], readDirs: [], ...trace, writes: (trace.writes ?? []).map(path => join(root, path)) } })
  return { result, other, unpack: () => unpackBuild(other, to) }
}
const refused = async (t: TestContext, why: RegExp, options: Parameters<typeof packed>[1]) => {
  const { result } = await packed(t, options)
  assert.match("no" in result ? result.no : "kept", why)
}

test("what the build wrote and removed, and nothing the install left", async t => {
  const { result, other, unpack } = await packed(t, { returned: '[["build",null]]', install: root => write(root, { ".husky/_/h": "hook", "node_modules/a/index.js": "a" }),
    build: root => { write(root, { "dist/app.txt": "built", "app.txt": "two" }); unlinkSync(join(root, "old.txt")); symlinkSync("app.txt", join(root, "dist/link")) } })
  assert.ok("size" in result, JSON.stringify(result))
  // A link that is there isn't followed.
  write(other, { "outside.txt": "safe" }); mkdirSync(join(other, "dist")); symlinkSync("../outside.txt", join(other, "dist/app.txt"))
  assert.equal(unpack(), '[["build",null]]')
  assert.deepEqual([readFileSync(join(other, "dist/app.txt"), "utf8"), readFileSync(join(other, "app.txt"), "utf8"), readFileSync(join(other, "outside.txt"), "utf8"), existsSync(join(other, "old.txt")), readlinkSync(join(other, "dist/link")), lstatSync(join(other, "dist/app.txt")).isFile()],
    ["built", "two", "safe", false, "app.txt", true])
})

test("not kept: files that were there before, and what can't be brought along", async t => {
  const build = (root: string) => write(root, { "dist/app.txt": "built" }), install = (root: string) => write(root, { "dist/types.d.ts": "t", "dist/more.d.ts": "t" })
  await refused(t, /^dist was there before the build/, { install, build })
  await refused(t, /^dist was there before the build/, { install, build: root => unlinkSync(join(root, "dist/more.d.ts")) })
  await refused(t, /^app.txt wasn't as committed/, { install: root => write(root, { "app.txt": "patched" }), build })
  await refused(t, /link that leads outside/, { build: root => { build(root); symlinkSync("/etc/hosts", join(root, "dist/hosts")) } })
  await refused(t, /link that leads outside/, { build: root => { build(root); symlinkSync("../../outside", join(root, "dist/up")) } })
  await refused(t, /which is no file/, { build: root => { build(root); execFileSync("mkfifo", [join(root, "dist/pipe")]) } })
  await refused(t, /bigger than 64 MB/, { build: root => { build(root); truncateSync(join(root, "dist/app.txt"), 64 * 1024 * 1024) } })
  await refused(t, /ran Docker/, { build, trace: { docker: true } })
  await refused(t, /^what the build returned/, { build, returned: "" })
  await refused(t, /changed Git's data \(\.git\/refs\/tags\/v1\)/, { build, trace: { writes: [".git/refs/tags/v1"] } })
  await refused(t, /wrote node_modules\/a\/built\.js/, { build: root => { build(root); write(root, { "node_modules/a/built.js": "1" }) }, trace: { writes: ["node_modules/a/built.js"] } })
  for (const cache of ["node_modules/.vite/task-cache/a", "node_modules/.cache/a", "node_modules/.tmp/tsconfig.tsbuildinfo", "node_modules/.mf/a", ".git/index", "../home/.npmrc"])
    await refused(t, /^kept$/, { build: root => { build(root); if (!cache.startsWith(".git")) write(root, { [cache]: "1" }) }, trace: { writes: [cache] } })
})

test("a pack that is cut off, or names a file outside, isn't used", async t => {
  const { other, unpack } = await packed(t, { build: root => write(root, { "dist/app.txt": "built" }) }), pack = join(dirname(other), "pack"), whole = readFileSync(pack)
  writeFileSync(pack, whole.subarray(0, -1)); assert.throws(unpack, /isn't whole/)
  for (const name of ["../x", "/etc/x", ".git/config", "node_modules/a.js"]) {
    writeFileSync(pack, `${JSON.stringify({ version: 1, files: [[name, 0o644, 0]], gone: [], empty: [], returned: "[]" })}\n`); assert.throws(unpack, /has a file called/)
  }
})
