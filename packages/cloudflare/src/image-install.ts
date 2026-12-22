/**
 * The install a project's image holds (apps/effect-ci dependency-image.ts), and whether a commit may use it: only when
 * nothing the install read has changed. Otherwise all it made goes, and the check installs from the downloads the
 * image also holds. Never on top of what an earlier commit installed.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { changedInput, changesOf, type ChangedPath } from "@effect-ci/ci/supersede"
import { checkReadsOf, type InstallTrace } from "./check-reads.ts"
import { imageInstallName, installVariablesName, keptInstallName } from "./source-checkout.ts"

/** Package managers' downloads (`packageCacheEnvironment`). */
const downloads = ".effect-ci"
/** Cloudflare refuses a layer with over 100,000 hard links. */
const maximumHardLinks = 90_000

interface ImageInstall {
  /** The command that made it. */
  readonly command: string
  /** The commit's files, by path: Git's mode and hash. */
  readonly files: Readonly<Record<string, string>>
  /** What the install read of them, and what it wrote. */
  readonly reads: { readonly files: Readonly<Record<string, true>>; readonly dirs: Readonly<Record<string, true>> }
  /** What it made outside the checkout, such as a browser in the home folder. */
  readonly outside: ReadonlyArray<string>
  /** The variables it had (standalone-program.ts `installVariables`). */
  readonly variables: string
  readonly trace: InstallTrace
  /** When it started, in ms. */
  readonly at: number
  /** Why no other commit can use it. */
  readonly never?: string
}

const git = (root: string, ...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 2 ** 28 })
const listed = (text: string) => text.split("\0").filter(Boolean)
const committed = (root: string) => Object.fromEntries(listed(git(root, "ls-tree", "-r", "-z", "HEAD")).map(line => {
  const [meta, path] = [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)]
  return [path, meta] as const
}))

const folders = (paths: Iterable<string>) => {
  const all = new Set<string>()
  for (const path of paths) for (let at = dirname(path); at !== "." && !all.has(at); at = dirname(at)) all.add(at)
  return all
}
const changes = (before: ImageInstall["files"], after: ImageInstall["files"]) => {
  const paths: Array<ChangedPath> = []
  for (const path of Object.keys({ ...before, ...after })) if (before[path] !== after[path]) paths.push([path in before ? path in after ? "M" : "D" : "A", path])
  const [had, has] = [folders(Object.keys(before)), folders(Object.keys(after))]
  for (const folder of had) if (!has.has(folder)) paths.push(["D", folder, "folder"])
  for (const folder of has) if (!had.has(folder)) paths.push(["A", folder, "folder"])
  return changesOf("the image's commit", "this commit", paths)
}

const beforeName = ".effect-ci-before-install"
/** The versions of Node.js and package managers a project names, and their own notes: not the work of its install scripts. */
const tools = [".effect-ci-node", ".vite-plus", ".cache/node", ".cache/node-gyp", ".cache/pnpm", ".local/share/pnpm", ".local/state/pnpm", ".yarn/berry"]
/** Everything outside the checkout, and for a file what any write to it changes. */
const outsideOf = (root: string, workspace: string): Record<string, string> => {
  const found: Record<string, string> = {}
  const kept = tools.map(path => join(homedir(), path)), skipped = new Set([root, "/proc", "/sys", "/dev", "/mnt/source", ...kept])
  const walk = (folder: string) => {
    let entries
    // The install runs as the same user: it can't see in there either.
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (skipped.has(path) || (folder === workspace && /^\.(effect-ci|install\.sh$)/.test(entry.name))) continue
      if (entry.isDirectory()) {
        // One that holds a tool's folder stays with it.
        if (!kept.some(tool => tool.startsWith(`${path}/`))) found[path] = "folder"
        walk(path); continue
      }
      const { ctimeMs, size, ino } = lstatSync(path)
      found[path] = `${ctimeMs} ${size} ${ino}`
    }
  }
  // Elsewhere than in a Linux image (tests) it is only what the install is given.
  for (const folder of process.platform === "linux" && workspace === "/workspace" ? ["/"] : [homedir(), workspace]) walk(folder)
  return found
}

/** Before the image's install: what `recordInstall` compares with. */
export const beforeInstall = (root: string, workspace: string): void => {
  const before = join(workspace, beforeName)
  mkdirSync(before)
  for (const name of ["config", "hooks"]) cpSync(join(root, ".git", name), join(before, name), { recursive: true })
  writeFileSync(join(before, "outside.json"), JSON.stringify(outsideOf(root, workspace)))
}

const yarnVersion = (root: string) => { try { return execFileSync("yarn", ["--version"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) } catch { return "" } }

/** In the image's build, after its traced install: record it, and leave only what it made. */
export const recordInstall = (root: string, workspace: string, command: string): string => {
  const before = join(workspace, beforeName)
  const [had, has] = [JSON.parse(readFileSync(join(before, "outside.json"), "utf8")) as Record<string, string>, outsideOf(root, workspace)]
  // What was there can't be put back for a check that installs afresh: no image, and each check installs in the usual one.
  const written = Object.keys(had).find(path => has[path] !== had[path])
  if (written !== undefined) throw Error(`the project's install changes ${written}, outside its checkout`)
  const outside = Object.keys(has).filter(path => !(path in had) && !(dirname(path) in has && !(dirname(path) in had)))
  const trace = JSON.parse(readFileSync(join(workspace, ".effect-ci-install.json"), "utf8")) as InstallTrace
  const files = committed(root)
  const known = checkReadsOf(root, root, { exitCode: 0, incomplete: null, followed: true, reads: [], readDirs: [], writes: [] }, { untracked: [], install: trace })
  const settings = (at: string) => JSON.stringify([readFileSync(join(at, "config"), "utf8"), existsSync(join(at, "hooks")) ? readdirSync(join(at, "hooks")).sort() : []])
  checkDownloads(join(root, downloads, "cache"))
  const modules = join(root, "node_modules/.modules.yaml")
  // With `nodeLinker: pnpm` Yarn leaves neither file. One the project committed says nothing about this install.
  const proven = /^p?npm /.test(command) || (command.startsWith("yarn ") && ["node_modules/.yarn-state.yml", ".pnp.cjs"].some(path => !(path in files) && existsSync(join(root, path))) && yarnVersion(root).startsWith("4."))
  const never = !proven ? "only pnpm's, npm's and Yarn 4's (with node_modules, or with a .pnp.cjs that isn't committed) are proven to be the same"
    // pnpm's `enableGlobalVirtualStore`.
    : existsSync(modules) && /"?virtualStoreDir"?: *"?[^"\n]*\/links"?/.test(readFileSync(modules, "utf8")) ? "its packages are inside pnpm's store"
    : !known ? trace.untraced ?? "what it read isn't known"
    : git(root, "status", "--porcelain", "--untracked-files=no") ? "it changes a file the project committed"
    // Such as Husky's: a checkout doesn't have them.
    : settings(before) !== settings(join(root, ".git")) ? "it changes Git's settings" : undefined
  const record: ImageInstall = { command, files, reads: { files: known?.files ?? {}, dirs: known?.dirs ?? {} }, outside, variables: readFileSync(join(workspace, installVariablesName), "utf8"), trace, at: Math.floor(statSync(before).mtimeMs), ...(never ? { never } : {}) }
  writeFileSync(join(workspace, imageInstallName), JSON.stringify(record))
  rmSync(before, { recursive: true })
  for (const path of Object.keys(files)) rmSync(join(root, path), { force: true })
  rmSync(join(root, ".git"), { recursive: true })
  for (const folder of [...folders(Object.keys(files))].sort((a, b) => b.length - a.length)) try { rmdirSync(join(root, folder)) } catch { /* It holds something the install made. */ }
  limitHardLinks(root, maximumHardLinks)
  return never ? `no other commit can use this install: ${never}. They install from its downloads` : "commits that change nothing this install read use it"
}

/** An install script that edits a package edits its download too, where the two are one file. pnpm compares times to notice
 * that, and a layer keeps only whole seconds. So each file of its store is checked against its name, its SHA-512, and one
 * that differs goes: pnpm downloads it again. Its ready-made packages (`links`) and Bun's downloads have no such name, and
 * Yarn links to its unpacked files without a look at them: none stay. Yarn checks its archives against the lockfile. */
export const checkDownloads = (cache: string, home = homedir()): void => {
  for (const unchecked of [join(cache, "bun"), join(home, ".yarn/berry/index")]) rmSync(unchecked, { recursive: true, force: true })
  const store = join(cache, "pnpm")
  for (const version of existsSync(store) ? readdirSync(store) : []) {
    rmSync(join(store, version, "links"), { recursive: true, force: true })
    const files = join(store, version, "files")
    for (const folder of existsSync(files) ? readdirSync(files) : []) if (/^[0-9a-f]{2}$/.test(folder)) for (const name of readdirSync(join(files, folder))) {
      const hash = /^([0-9a-f]{126})(-exec)?$/.exec(name)?.[1], path = join(files, folder, name)
      if (hash && createHash("sha512").update(readFileSync(path)).digest("hex") !== folder + hash) rmSync(path)
    }
  }
}

/** A package manager links each installed file to its download. Too many for one layer: the downloads go first, then every file is its own. */
export const limitHardLinks = (root: string, maximum: number): void => {
  const linked = () => {
    const inodes = new Set<number>(), paths: Array<string> = []
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name), { nlink, ino } = lstatSync(path)
      if (nlink > 1) { paths.push(path); inodes.add(ino) }
    }
    return paths.length - inodes.size > maximum ? paths : undefined
  }
  if (!linked()) return
  rmSync(join(root, downloads), { recursive: true, force: true })
  for (const path of linked() ?? []) { copyFileSync(path, `${path}.copy`); renameSync(`${path}.copy`, path) }
}

/** After a checkout in the image: keep its install when this commit's own would do the same, else delete all it made. `caches`: declared by the project. */
export const useInstall = (root: string, workspace: string, caches: ReadonlyArray<string> = []): string => {
  const at = join(workspace, imageInstallName), kept = join(workspace, keptInstallName)
  const image = JSON.parse(readFileSync(at, "utf8")) as ImageInstall
  // Once: after this, a command of the project may have changed anything here.
  rmSync(at)
  const changed = changes(image.files, committed(root))
  const input = changedInput(image.reads, changed)
    // Git writes other bytes for the same file.
    ?? [...changed.files].find(path => path.endsWith(".gitattributes"))
  const why = image.never ? `an install here can't be reused, as ${image.never}` : input === undefined ? undefined : `${input} changed since the project's image was built`
  writeFileSync(`${kept}.why`, why ?? "")
  if (why) {
    git(root, "clean", "-ffdxq", ...[downloads, ...caches].map(path => `--exclude=/${path.replace(/[\\*?[\]!# ]/g, "\\$&")}`))
    for (const path of image.outside) rmSync(path, { recursive: true, force: true })
    return why
  }
  // The files the install read are as old as they were for it: a package manager that finds a newer one runs the project's
  // scripts again in the check's own install.
  const read = Object.keys(image.reads.files).filter(path => path in image.files)
  for (const path of read) utimesSync(join(root, path), image.at / 1000, image.at / 1000)
  execFileSync("git", ["-C", root, "update-index", "-z", "--stdin"], { input: read.map(path => `${path}\0`).join("") })
  writeFileSync(`${kept}.json`, `${JSON.stringify(image.trace)}\n`)
  writeFileSync(`${kept}.variables`, image.variables)
  writeFileSync(`${kept}.outside`, image.outside.map(path => `${path}\0`).join(""))
  writeFileSync(kept, image.command)
  return "nothing this commit's install reads has changed"
}
