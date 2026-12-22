/**
 * The install a project's image holds (apps/effect-ci dependency-image.ts), and whether a commit may use it: only when
 * nothing the install read has changed. Otherwise all it made goes, and the check installs from the downloads the
 * image also holds. Never on top of what an earlier commit installed.
 */
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { changedInput, changesOf, type ChangedPath } from "@effect-ci/ci/supersede"
import { checkReadsOf, type InstallTrace } from "./check-reads.ts"
import { imageInstallName, keptInstallName } from "./source-checkout.ts"

/** Package managers' downloads (`packageCacheEnvironment`). */
const downloads = ".effect-ci"
/** Cloudflare refuses a layer with over 100,000 hard links. */
const maximumHardLinks = 90_000

interface ImageInstall {
  /** The command that made it. */
  readonly command: string
  /** The commit's files, by path: Git's mode and hash. */
  readonly files: Readonly<Record<string, string>>
  /** What the install read of them, and what it left beside them. */
  readonly reads: { readonly files: Readonly<Record<string, true>>; readonly dirs: Readonly<Record<string, true>> }
  readonly made: ReadonlyArray<string>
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

/** In the image's build, after its traced install: record it, and leave only what it made. `gitBefore`: the checkout's `.git` before it. */
export const recordInstall = (root: string, workspace: string, command: string, gitBefore: string): string => {
  const trace = JSON.parse(readFileSync(join(workspace, ".effect-ci-install.json"), "utf8")) as InstallTrace
  const files = committed(root)
  const known = checkReadsOf(root, root, { exitCode: 0, incomplete: null, followed: true, reads: [], readDirs: [], writes: [] }, { untracked: [], install: trace })
  const settings = (at: string) => JSON.stringify([readFileSync(join(at, "config"), "utf8"), existsSync(join(at, "hooks")) ? readdirSync(join(at, "hooks")).sort() : []])
  const never = !known ? trace.untraced ?? "what it read isn't known"
    : git(root, "status", "--porcelain", "--untracked-files=no") ? "it changes a file the project committed"
    // Such as Husky's: a checkout doesn't have them.
    : settings(gitBefore) !== settings(join(root, ".git")) ? "it changes Git's settings" : undefined
  const made = listed(git(root, "ls-files", "--others", "--directory", "-z")).filter(path => path !== `${downloads}/`)
  const record: ImageInstall = { command, files, reads: { files: known?.files ?? {}, dirs: known?.dirs ?? {} }, made, trace, at: Math.floor(statSync(gitBefore).mtimeMs), ...(never ? { never } : {}) }
  writeFileSync(join(workspace, imageInstallName), JSON.stringify(record))
  for (const path of Object.keys(files)) rmSync(join(root, path), { force: true })
  rmSync(join(root, ".git"), { recursive: true })
  for (const folder of [...folders(Object.keys(files))].sort((a, b) => b.length - a.length)) try { rmdirSync(join(root, folder)) } catch { /* It holds something the install made. */ }
  limitHardLinks(root, maximumHardLinks)
  return never ? `no other commit can use this install: ${never}. They install from its downloads` : "commits that change nothing this install read use it"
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
  const stays = [downloads, ...caches, ...(why ? [] : image.made)].map(path => `--exclude=/${path.replace(/[\\*?[\]!# ]/g, "\\$&")}`)
  git(root, "clean", "-ffdxq", ...stays)
  writeFileSync(`${kept}.why`, why ?? "")
  if (why) return why
  // The files the install read are as old as they were for it: a package manager that finds a newer one runs the project's
  // scripts again in the check's own install.
  for (const path of Object.keys(image.reads.files)) if (path in image.files) utimesSync(join(root, path), image.at / 1000, image.at / 1000)
  git(root, "update-index", "-q", "--refresh")
  writeFileSync(`${kept}.json`, `${JSON.stringify(image.trace)}\n`)
  writeFileSync(kept, image.command)
  return "nothing this commit's install reads has changed"
}
