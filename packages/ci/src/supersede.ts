/**
 * Supersede per check, by inputs. When a new commit lands while a check runs, compare the check's
 * traced inputs between the commit it started on and the new one:
 *
 * - unchanged: it keeps running, and its result counts for the new commit;
 * - changed: it is cancelled and reruns on the new commit.
 *
 * A running check has no trace for this commit yet, so its last record (same command, same
 * checkout) predicts its reads. A check with no record is treated as changed. Once a kept check
 * finishes, its real reads are checked against the same change; any overlap reruns it.
 *
 * The protected default branch never cancels: every commit there gets a verdict.
 */
import { execFileSync } from "node:child_process"
import { dirname } from "node:path"
import type { TraceRecord } from "./trace.ts"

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

/** What changed between two commits: changed files, and folders whose entries changed. */
export interface CommitChanges {
  readonly from: string
  readonly to: string
  readonly files: ReadonlySet<string>
  readonly dirs: ReadonlySet<string>
}

export const commitChanges = (root: string, from: string, to: string): CommitChanges => {
  const files = new Set<string>()
  const dirs = new Set<string>()
  const fields = (git(root, "diff", "--name-status", "--no-renames", "-z", from, to) ?? "").split("\0").filter(Boolean)
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [status, path] = [fields[index]!, fields[index + 1]!]
    files.add(path)
    // An added or deleted path changes its folder's listing, and every new or emptied parent's.
    if (status === "A" || status === "D") for (let parent = dirname(path); ; parent = dirname(parent)) {
      dirs.add(parent === "." ? "" : parent)
      if (parent === ".") break
    }
  }
  return { from, to, files, dirs }
}

/**
 * The first input of `record` that `changes` touched, or undefined when every one is unchanged.
 * No record means no trace yet: changed.
 */
export const changedInput = (record: TraceRecord | undefined, changes: CommitChanges): string | undefined => {
  if (!record) return "no trace yet"
  for (const path of Object.keys(record.files)) if (changes.files.has(path)) return path
  for (const path of Object.keys(record.dirs)) if (changes.dirs.has(path)) return `${path}/`
  return undefined
}

export const short = (commit: string) => commit.slice(0, 7)
