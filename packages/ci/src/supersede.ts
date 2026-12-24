/**
 * Supersede per check, by inputs. When a new commit lands while a check runs, compare the check's
 * traced inputs between the commit it started on and the new one:
 *
 * - unchanged: it keeps running, and its result counts for the new commit;
 * - changed: it is cancelled and reruns on the new commit.
 *
 * A running check has no trace for this commit yet, so its last record (same command, same
 * checkout) predicts its reads. A check with no record is treated as changed. Once a kept check finishes, its real reads are checked against the same
 * change; any overlap reruns it.
 *
 * The protected default branch never cancels: every commit there gets a verdict.
 */
import { execFileSync } from "node:child_process"
import { dirname } from "node:path"
import { answeredByHost, commitVariables, gitPhrases, gitQuestions, harmlessSettings, harmlessVariables, nothingMore, namesCommit, type GitAnswers } from "./git-inputs.ts"

export { answeredByHost, commitVariables, gitPhrases, gitQuestions, harmlessSettings, harmlessVariables, nothingMore, namesCommit, type GitAnswers }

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
  /** Those of `files` that are only a folder, that appeared or went. */
  readonly folders?: ReadonlySet<string>
  /** Those of `files` that appeared or went: for people, never a decision. */
  readonly came?: ReadonlyMap<string, "new" | "gone">
  /** What Git answers in a checkout of `to`. A question that isn't here counts as changed. */
  readonly answers?: GitAnswers
  /** The diff couldn't be read: anything may have changed. */
  readonly unknown?: true
}

/** One changed path between two commits: added, deleted, or modified (Git's name-status letters), and whether it is a folder. */
export type ChangedPath = readonly [status: string, path: string, folder?: "folder"]

/** What changed, from each changed path, a folder that appeared or went too: Git here, a tree walk on a Cloudflare host. */
export const changesOf = (from: string, to: string, paths: Iterable<ChangedPath>): CommitChanges => {
  const files = new Set<string>()
  const dirs = new Set<string>()
  const folders = new Set<string>(), others = new Set<string>(), came = new Map<string, "new" | "gone">()
  for (const [status, path, folder] of paths) {
    files.add(path)
    if (status === "A" || status === "D") came.set(path, status === "A" ? "new" : "gone")
    ;(folder ? folders : others).add(path)
    // It changes its own folder's listing. A parent's only changes when the folder itself is new or gone.
    if (status !== "M") dirs.add(dirname(path) === "." ? "" : dirname(path))
  }
  for (const path of others) folders.delete(path)
  return { from, to, files, dirs, folders, came }
}

export const commitChanges = (root: string, from: string, to: string): CommitChanges => {
  const diff = git(root, "diff", "--name-status", "--no-renames", "-z", from, to)
  const [before, after] = [from, to].map(commit => git(root, "ls-tree", "-r", "-d", "--name-only", "--full-tree", "-z", commit)?.split("\0").filter(Boolean))
  if (diff === undefined || !before || !after) return { from, to, files: new Set(), dirs: new Set(), unknown: true }
  const fields = diff.split("\0").filter(Boolean)
  const paths: Array<ChangedPath> = []
  for (let index = 0; index + 1 < fields.length; index += 2) paths.push([fields[index]!, fields[index + 1]!])
  const [had, has] = [new Set(before), new Set(after)]
  for (const folder of before) if (!has.has(folder)) paths.push(["D", folder, "folder"])
  for (const folder of after) if (!had.has(folder)) paths.push(["A", folder, "folder"])
  return changesOf(from, to, paths)
}

/** What a check read: files and listed folders, by path; `<folder>/**` is every file below one.
 * A `TraceRecord`, or just its paths. */
export interface TracedPaths {
  readonly files: Readonly<Record<string, unknown>>
  readonly dirs: Readonly<Record<string, unknown>>
  /** Files it wrote: one a commit changes was there first, so the check may have read it. */
  readonly outputs?: Readonly<Record<string, unknown>>
  /** What it asked Git, and Git's answers. */
  readonly answers?: GitAnswers
}

/**
 * The input of a command that ran a program the tracer can't see into: everything it may have read. That is every
 * file and folder of the checkout, also those Git ignores, the installed packages, Git's commit, branches and index, and
 * the tools on PATH. It is recorded only when the run left all of it as it found it, so what the program wrote needs no
 * record either: the next run is the same run again.
 */
export const wholeCheckout = "the checkout"

/** In `files`: Docker ran a container meanwhile, which may have read any file of the checkout. Not the commit's own name. */
export const dockerFiles = "any file, by Docker"

/**
 * The first input of `record` that `changes` touched, or undefined when every one is unchanged.
 * No record (no trace yet, or an untraced check) could have read anything, the commit's message too:
 * changed for any other commit, one with the same files as well.
 * What it read of Git comes last: that says only that something changed, a file says what.
 */
export const changedInput = (record: TracedPaths | undefined, changes: CommitChanges): string | undefined => {
  if (changes.unknown) return "an unreadable diff"
  if (!record) return changes.from !== changes.to ? "no trace yet" : undefined
  if (wholeCheckout in record.files && changes.from !== changes.to) return wholeCheckout
  const tree = changes.files.size > 0
  let git: string | undefined
  for (const [question, answer] of Object.entries(record.answers ?? {}))
    if (question !== nothingMore && changes.answers?.[question as keyof GitAnswers] !== answer) git ??= `.git, asked for ${question}`
  // The path itself, or one above it that isn't just a folder: a link that came, went or leads elsewhere
  // changes everything below it, and what a check looked for there in vain may be there now.
  const changed = (path: string): boolean => {
    if (changes.files.has(path)) return true
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const above = path.slice(0, end)
      if (changes.files.has(above) && !changes.folders?.has(above)) return true
    }
    return false
  }
  for (const path of Object.keys(record.files))
    if (changed(path)) return path
    else if ((path === ".git/index" && tree) || (namesCommit(path) && changes.from !== changes.to)) git ??= path
  for (const path of Object.keys(record.outputs ?? {})) if (changed(path)) return path
  for (const path of Object.keys(record.dirs)) {
    if (path.endsWith("/**")) {
      const folder = path.slice(0, -3)
      if ([...changes.files].some(file => file.startsWith(`${folder}/`)) || changed(`${folder}/`)) return path
    } else if (changes.dirs.has(path) || changed(`${path}/`)) return `${path}/`
    else if (namesCommit(path) && changes.from !== changes.to) git ??= `${path}/`
  }
  if (dockerFiles in record.files && tree) return `${[...changes.files].sort()[0]} (Docker may have read it)`
  return git
}

export const short = (commit: string) => commit.slice(0, 7)
