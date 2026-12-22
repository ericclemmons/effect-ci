/**
 * Supersede per check, by inputs. When a new commit lands while a check runs, compare the check's
 * traced inputs between the commit it started on and the new one:
 *
 * - unchanged: it keeps running, and its result counts for the new commit;
 * - changed: it is cancelled and reruns on the new commit.
 *
 * A running check has no trace for this commit yet, so its last record (same command, same
 * checkout) predicts its reads. A check with no record is treated as changed, unless both commits
 * have the same tree. Once a kept check finishes, its real reads are checked against the same
 * change; any overlap reruns it.
 *
 * The protected default branch never cancels: every commit there gets a verdict.
 */
import { execFileSync } from "node:child_process"
import { dirname } from "node:path"
import { namesCommit } from "./git-inputs.ts"

export { namesCommit }

const git = (root: string, ...args: ReadonlyArray<string>): string | undefined => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return undefined
  }
}

/** The commit the checkout is at, or undefined outside Git or before the first commit. */
export const headCommit = (root: string): string | undefined => git(root, "rev-parse", "--verify", "-q", "HEAD")

/**
 * The branch the checkout is on, or undefined when HEAD is detached. The protected branch is the
 * default branch: origin's HEAD, else init.defaultBranch, else main.
 */
export const currentBranch = (root: string): { readonly name: string; readonly protected: boolean } | undefined => {
  const name = git(root, "symbolic-ref", "-q", "--short", "HEAD")
  if (!name) return undefined
  const remoteDefault = git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD")?.replace(/^origin\//, "")
  return { name, protected: name === (remoteDefault || git(root, "config", "init.defaultBranch") || "main") }
}

/** What changed between two commits: changed files, folders that appeared or went, and folders whose entries changed. */
export interface CommitChanges {
  readonly from: string
  readonly to: string
  readonly files: ReadonlySet<string>
  readonly dirs: ReadonlySet<string>
  /** The diff couldn't be read: anything may have changed. */
  readonly unknown?: true
}

/** One changed path between two commits: added, deleted, or modified (Git's name-status letters). */
export type ChangedPath = readonly [status: string, path: string]

/** What changed, from each changed path, a folder that appeared or went too: Git here, a tree walk on a Cloudflare host. */
export const changesOf = (from: string, to: string, paths: Iterable<ChangedPath>): CommitChanges => {
  const files = new Set<string>()
  const dirs = new Set<string>()
  for (const [status, path] of paths) {
    files.add(path)
    // It changes its own folder's listing. A parent's only changes when the folder itself is new or gone.
    if (status !== "M") dirs.add(dirname(path) === "." ? "" : dirname(path))
  }
  return { from, to, files, dirs }
}

export const commitChanges = (root: string, from: string, to: string): CommitChanges => {
  const diff = git(root, "diff", "--name-status", "--no-renames", "-z", from, to)
  const [before, after] = [from, to].map(commit => git(root, "ls-tree", "-r", "-d", "--name-only", "--full-tree", "-z", commit)?.split("\0").filter(Boolean))
  if (diff === undefined || !before || !after) return { from, to, files: new Set(), dirs: new Set(), unknown: true }
  const fields = diff.split("\0").filter(Boolean)
  const paths: Array<ChangedPath> = []
  for (let index = 0; index + 1 < fields.length; index += 2) paths.push([fields[index]!, fields[index + 1]!])
  const [had, has] = [new Set(before), new Set(after)]
  for (const folder of before) if (!has.has(folder)) paths.push(["D", folder])
  for (const folder of after) if (!had.has(folder)) paths.push(["A", folder])
  return changesOf(from, to, paths)
}

/** What a check read: files and listed folders, by path; `<folder>/**` is every file below one.
 * A `TraceRecord`, or just its paths. */
export interface TracedPaths {
  readonly files: Readonly<Record<string, unknown>>
  readonly dirs: Readonly<Record<string, unknown>>
  /** Files it wrote: one a commit changes was there first, so the check may have read it. */
  readonly outputs?: Readonly<Record<string, unknown>>
}

/**
 * The first input of `record` that `changes` touched, or undefined when every one is unchanged.
 * No record (no trace yet, or an untraced check) could have read anything: changed, unless the two
 * commits have the same tree.
 */
export const changedInput = (record: TracedPaths | undefined, changes: CommitChanges): string | undefined => {
  if (changes.unknown) return "an unreadable diff"
  if (!record) return changes.files.size || changes.dirs.size ? "no trace yet" : undefined
  const tree = changes.files.size > 0
  for (const path of Object.keys(record.files))
    if (changes.files.has(path) || (path === ".git/index" && tree) || (namesCommit(path) && changes.from !== changes.to)) return path
  for (const path of Object.keys(record.outputs ?? {})) if (changes.files.has(path)) return path
  for (const path of Object.keys(record.dirs)) {
    if (path.endsWith("/**")) {
      if ([...changes.files].some(file => file.startsWith(path.slice(0, -2)))) return path
    } else if (changes.dirs.has(path) || (namesCommit(path) && changes.from !== changes.to)) return `${path}/`
  }
  return undefined
}

export const short = (commit: string) => commit.slice(0, 7)
