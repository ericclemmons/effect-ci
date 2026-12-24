/**
 * The files a passed build wrote, for the deploy that starts with it on another commit where nothing the build read is different.
 * The host packs them in the build's own Container (`packBuild`, untraced, after it ended) and gives them to the deploy's, whose CLI
 * puts them back (`unpackBuild`) at the moment `deploy` asks for `build`.
 *
 * That Container had the commit, the install and this one step. So everything there that the commit doesn't have, or has differently, and
 * that wasn't there before, is the build's work, hidden and git-ignored files too. What can't be packed whole isn't packed at all, and the next run builds.
 */
import { execFileSync } from "node:child_process"
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { isInstalledDependency, notInstalledFile } from "./input-evidence-match.ts"
import type { RawTrace } from "./trace.ts"

/** The most bytes one build may have. */
export const keptLimit = 64 * 1024 * 1024
/** Beside the trace of the build. */
export const buildFile = (trace: string): string => `${trace}.build`
/** What the build's steps returned, as its CLI left it (passed-steps.ts). */
export const returnedPath = ".effect-ci/cache/returned-steps.json"
/** Where the host puts a build for the deploy's CLI: outside the checkout. */
export const broughtPath = "/tmp/effect-ci-brought-build"

/** By its first line. Its files' bytes follow, in this order. */
interface Pack {
  readonly version: 1
  /** A name, its mode, and its size or where a link leads. */
  readonly files: ReadonlyArray<readonly [path: string, mode: number, holds: number | string]>
  /** The commit's files it removed. */
  readonly gone: ReadonlyArray<string>
  /** Folders with nothing in them. */
  readonly empty: ReadonlyArray<string>
  readonly returned: string
}

/** Git's, the install's and ours, and Turborepo's cache: `deploy` could replay a branch's result from that. */
const own = (name: string) => [".git", ".effect-ci", "node_modules", ".turbo"].includes(name)
const inside = (root: string, path: string) => path === root || path.startsWith(`${root}/`)

/** Written there, it is no part of the build: the tools make it again themselves. */
const madeAgain = (path: string) => notInstalledFile(path) || /(^|\/)node_modules\/\.(tmp|mf)(\/|$)/.test(path)

export const packBuild = ({ root, commit, trace, returned, before, to }: { readonly root: string; readonly commit: string; readonly trace: RawTrace; readonly returned: string | undefined;
  /** What was there when it started and no commit has: files, and folders that end in a slash. */ readonly before: { readonly paths: ReadonlyArray<string>; readonly at: number }; readonly to: string }): { readonly size: number } | { readonly no: string } => {
  if (!returned) return { no: "what the build returned, or was given by the workflow, can't be kept" }
  if (trace.docker) return { no: "the build ran Docker" }
  const isFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true
  for (const path of trace.writes) {
    if (!inside(root, path)) continue
    const name = relative(root, path)
    if (/^\.git\/(?!index(\.lock)?$|objects\/)/.test(name)) return { no: `the build changed Git's data (${name})` }
    // A tracer reports a folder it found there as written too.
    if (isInstalledDependency(name) && !madeAgain(name) && !isFolder(path)) return { no: `the build wrote ${name}` }
  }
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 2 ** 30 }).split("\0").filter(Boolean)
  const changed = new Set(git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", commit)), tracked = new Set(git("ls-tree", "-r", "-z", "--name-only", "--full-tree", commit))
  /** Nothing in it was written, made or removed since the build started. */
  const untouched = (path: string): boolean => {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    return !!stat && stat.ctimeMs < before.at && (!stat.isDirectory() || readdirSync(path).every(name => own(name) || untouched(join(path, name))))
  }
  // The install made it, and the deploy's own install does. With the build's files among it, nobody can tell whose is whose.
  const there = before.paths.map(path => path.replace(/\/$/, "")).filter(path => !path.split("/").some(own))
  for (const path of there) if (!untouched(join(root, path))) return { no: `${path} was there before the build, which changed it` }
  const installed = new Set(there)
  const files: Array<Pack["files"][number]> = [], empty: Array<string> = []
  let size = 0, no: string | undefined
  const visit = (folder: string): void => {
    const entries = readdirSync(join(root, folder), { withFileTypes: true })
    if (!entries.length && folder) empty.push(folder)
    for (const entry of entries) {
      const name = folder ? `${folder}/${entry.name}` : entry.name
      if (own(entry.name) || no || installed.has(name)) continue
      if (entry.isDirectory()) { visit(name); continue }
      if (tracked.has(name) && !changed.has(name)) continue
      const stat = lstatSync(join(root, name))
      if (stat.ctimeMs < before.at && tracked.has(name)) no = `${name} wasn't as committed before the build`
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(join(root, name)), at = resolve(root, dirname(name), target)
        let real = at
        try { real = realpathSync(join(root, name)) } catch { /* It leads nowhere, here and there. */ }
        if (!inside(root, at) || !inside(realpathSync(root), real) && !inside(root, real)) no = `the build made ${name}, a link that leads outside the project`
        files.push([name, 0, target])
      } else if (stat.isFile()) { files.push([name, stat.mode & 0o777, stat.size]); size += stat.size }
      else no = `the build made ${name}, which is no file`
    }
  }
  visit("")
  if (no) return { no }
  const packed = new Set(files.map(([name]) => name))
  const head = Buffer.from(`${JSON.stringify({ version: 1, files, gone: [...changed].filter(name => tracked.has(name) && !packed.has(name)), empty, returned } satisfies Pack)}\n`)
  if (head.length + size > keptLimit) return { no: `the build is bigger than ${keptLimit / 1024 / 1024} MB` }
  const pack = openSync(to, "w", 0o600)
  try {
    writeSync(pack, head)
    for (const [name, , holds] of files) if (typeof holds === "number") {
      const bytes = readFileSync(join(root, name))
      if (bytes.length !== holds) return { no: `${name} still changed after the build` }
      for (let at = 0; at < bytes.length;) at += writeSync(pack, bytes, at)
    }
  } finally { closeSync(pack) }
  return { size: head.length + size }
}

/** Puts them back, over what is there. Returns what the build returned. */
export const unpackBuild = (root: string, from: string): string => {
  const pack: Buffer = readFileSync(from), end = pack.indexOf(10)
  const { version, files, gone, empty, returned } = JSON.parse(new TextDecoder().decode(pack.subarray(0, end))) as Pack
  const at = (name: string) => {
    if (isAbsolute(name) || name.split("/").some(part => part === ".." || part === "" || own(part))) throw new Error(`a kept build has a file called ${name}`)
    return join(root, name)
  }
  if (version !== 1) throw new Error("another version packed the build")
  for (const name of gone) rmSync(at(name), { force: true })
  for (const name of empty) mkdirSync(at(name), { recursive: true })
  let start = end + 1
  for (const [name, mode, holds] of files) {
    const path = at(name)
    mkdirSync(dirname(path), { recursive: true })
    // Never through a link that is there.
    rmSync(path, { force: true, recursive: true })
    if (typeof holds === "string") { symlinkSync(holds, path); continue }
    writeFileSync(path, pack.subarray(start, start += holds))
    chmodSync(path, mode)
  }
  if (start !== pack.length) throw new Error("a kept build isn't whole")
  return returned
}
