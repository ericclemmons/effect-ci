/**
 * What a check read, worked out from its trace, its install's and the checkout just before it ran. A host does this
 * in the check's Container (check-reads-main.ts): the traces of a big project are many megabytes, and its Objects
 * share 128 MB. Only the compressed record leaves it.
 */
import type { sharedTasksOf } from "./shared-tasks.ts"
import { dockerFiles, type GitAnswers } from "@effect-ci/ci/supersede"
import { isInstalledDependency } from "@effect-ci/ci/input-evidence-match"
import { packagesFolder, rawTrace, tracedInputs, unreadableName, type RawTrace } from "@effect-ci/ci/trace"
import { keptLimit } from "@effect-ci/ci/kept-build"
import { packedLimit, packReads, type PackedReads } from "./packed-reads.ts"

/** What a check read, by path. Cloudflare keeps paths only: changes come from commits, not digests. */
export interface CheckReads {
  readonly files: Readonly<Record<string, true>>
  readonly dirs: Readonly<Record<string, true>>
  readonly answers?: GitAnswers
}

/** The text of the written files a record lists one by one; above it, their folders. */
const writtenLimit = 256 * 1024
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** What a host's install did, for the files in the checkout that no commit has. */
export interface InstallTrace {
  /** Why what the install read isn't known. No check counts for another commit then. */
  readonly untraced?: string
  /** Each traced install here: the package manager and every script it ran, the project's own or a dependency's. */
  readonly scripts: ReadonlyArray<Pick<RawTrace, "reads" | "readDirs" | "writes"> & { readonly cwd: string
    /** It ran on a branch, so its Git's HEAD named no commit: a script that asked for the commit read the branch. */
    readonly branch?: true }>
  /** Workspace packages linked into node_modules: the link, and the folder it leads to. Its scripts' paths are real ones (`RawTrace.followed`). */
  readonly links: Readonly<Record<string, string>>
}

/** The checkout just before a check ran: its untracked files (a folder ends in `/` and stands for all in it), and its install. */
export interface CheckoutBefore {
  readonly untracked: ReadonlyArray<string>
  readonly install?: InstallTrace
  /** What ran in this checkout before it: the same check, until it stopped to ask for an approval. */
  readonly earlier?: ReadonlyArray<RawTrace>
}

/** Where a host's install leaves its `InstallTrace`, one line of JSON. */
export const installTracePath = "/workspace/.effect-ci-install.json"

/** Writes the state of the checkout for `checkoutBefore`; without its last line it isn't whole. */
export const describeCheckout = (root: string, path: string) =>
  `mkdir -p .effect-ci/cache; { [ -s ${installTracePath} ] && cat ${installTracePath} || echo null; ` +
  // A check that ran here before left its own.
  `for f in .effect-ci/cache/supersede-*.json.before; do [ ! -e "$f" ] || [ "$f" = ${quote(path)} ] || echo "//\${f%.before}"; done; ` +
  `git -c core.quotePath=false -C ${quote(root)} ls-files --others --directory && echo //; } > ${quote(path)} 2>/dev/null; `

export const checkoutBefore = async (text: string | undefined, readFile: (path: string) => Promise<string | undefined>): Promise<CheckoutBefore | undefined> => {
  const [install, ...lines] = (text ?? "").trimEnd().split("\n")
  if (lines.pop() !== "//") return undefined
  const trace = JSON.parse(install!) as InstallTrace | null
  const earlier = await Promise.all(lines.filter(line => line.startsWith("//")).map(async line => {
    const text = await readFile(line.slice(2))
    return text ? rawTrace(text) : { incomplete: "what an earlier check did in this checkout isn't known", exitCode: 1, reads: [], readDirs: [], writes: [] }
  }))
  const paths = lines.filter(line => !line.startsWith("//"))
  return { ...(earlier.length ? { earlier } : {}), untracked: paths.map(path => path.startsWith('"') ? JSON.parse(path) as string : path), ...(trace ? { install: trace } : {}) }
}

/** The checkout paths a finished, complete trace read, relative to `root`; undefined when it can't be reused. */
export const checkReadsOf = (root: string, cwd: string, trace: RawTrace, before: CheckoutBefore = { untracked: [] }): CheckReads | undefined => {
  const reads = readsOf(root, cwd, trace, before)
  return typeof reads === "string" ? undefined : reads
}

/** Written files by path, or, when they are too many to list, `<folder>/**` for each of their folders
 * (then those folders' parents): any commit that changes a file below one counts as a change. */
const writtenPaths = (paths: ReadonlyArray<string>): { readonly files: ReadonlyArray<string>; readonly below: ReadonlyArray<string> } => {
  const tooMany = (list: ReadonlyArray<string>) => JSON.stringify(list).length > writtenLimit
  if (!tooMany(paths)) return { files: paths, below: [] }
  const parent = (path: string) => path.slice(0, path.lastIndexOf("/"))
  let folders = [...new Set(paths.filter(path => path.includes("/")).map(parent))]
  while (tooMany(folders) && folders.some(path => path.includes("/")))
    folders = [...new Set(folders.map(path => path.includes("/") ? parent(path) : path))]
  return { files: paths.filter(path => !path.includes("/")), below: folders }
}

/** The first untracked file `trace` read, when nothing says what made it: no traced install ran before the check. */
const unexplained = (root: string, trace: Pick<RawTrace, "reads" | "readDirs">, untracked: ReadonlyArray<string>): string | undefined => {
  const files = new Set(untracked.filter(path => !path.endsWith("/"))), folders = new Set(untracked.filter(path => path.endsWith("/")).map(path => path.slice(0, -1)))
  // A listed folder shows the untracked entries in it.
  const listed = new Set([...files, ...folders].map(path => path.slice(0, Math.max(0, path.lastIndexOf("/")))))
  const relative = (path: string) => path === root ? "" : path.startsWith(`${root}/`) ? path.slice(root.length + 1).replace(/\/$/, "") : undefined
  const unknown = (path: string | undefined, folder: boolean) => {
    if (path === undefined || path === ".effect-ci" || path.startsWith(".effect-ci/cache")) return false
    if (files.has(path) || (folder && listed.has(path))) return true
    // All in a folder it moved.
    if (path.endsWith("/**") && [...files, ...folders].some(one => one.startsWith(path.slice(0, -2)))) return true
    for (let at = path; at; at = at.slice(0, Math.max(0, at.lastIndexOf("/")))) if (folders.has(at)) return true
    return false
  }
  return trace.reads.map(relative).find(path => unknown(path, false)) ?? trace.readDirs.map(relative).find(path => unknown(path, true))
}

/** What a check read, or why that isn't known. */
const readsOf = (root: string, cwd: string, raw: RawTrace, before: CheckoutBefore): CheckReads | string => {
  if (raw.exitCode !== 0 || raw.incomplete) return raw.incomplete ?? "it failed"
  const trace = raw, { install } = before
  if (install?.untraced) return install.untraced
  const lost = before.earlier?.find(trace => trace.incomplete)
  if (lost) return lost.incomplete!
  if ([raw, ...before.earlier ?? []].some(trace => trace.git)) return "what it asked Git isn't known"
  if (![raw, ...before.earlier ?? []].every(trace => trace.followed)) return "where the links it read through lead isn't known"
  const unknown = install ? undefined : unexplained(root, trace, before.untracked.filter(path => path !== ".effect-ci/"))
  if (unknown !== undefined) return `it read '${unknown}', which no commit has and no traced install made`
  const docker = [trace, ...before.earlier ?? []].some(trace => trace.docker), untracked = before.untracked.find(path => path !== ".effect-ci/")
  if (docker && !install && untracked) return `Docker may have read '${untracked}', which no commit has and no traced install made`
  // An install script may write anything, anywhere: every check depends on all that the install read. So does
  // a check on what ran in its checkout before it.
  const all = [...[trace, ...before.earlier ?? []].map(trace => tracedInputs(root, cwd, trace)), ...(install?.scripts ?? []).map(script => {
    const read = tracedInputs(root, script.cwd, script)
    return script.branch ? { ...read, files: read.files.filter(path => path !== ".git/HEAD") } : read
  })]
  const inputs = { files: all.flatMap(({ files }) => files), dirs: all.flatMap(({ dirs }) => dirs), lockfiles: all.flatMap(({ lockfiles }) => lockfiles),
    writes: all.flatMap(({ writes }) => [...writes]), packages: all.flatMap(({ packages }) => packages) }
  // Such as what an install read: in no trace here.
  const odd = [...inputs.files, ...inputs.dirs, ...inputs.writes, ...inputs.packages].find(unreadableName)
  if (odd !== undefined) return `it used ${odd}, a name that can't be read back`
  // Git may track files in a node_modules folder (a fixture). A commit only changes tracked files, so any
  // change below one the check read or wrote in is an input. What was installed there is in no commit:
  // what the install read stands for it.
  const packages = new Set(inputs.packages)
  const written = inputs.writes.filter(path => {
    if (!isInstalledDependency(path)) return true
    packages.add(packagesFolder(path))
    return false
  })
  const { files: writes, below } = writtenPaths(written)
  const reads: CheckReads = {
    // A file it wrote counts too: one a commit changes was in the checkout first, so the check may have
    // read it. A check's checkout is detached: its HEAD is the commit. Files outside the checkout are
    // the Container's, which the check's key covers (`SupersedeOptions.environment`).
    files: Object.fromEntries([...inputs.files, ...inputs.lockfiles, ...writes]
      .map(path => [path === ".git/HEAD" ? ".git/commit" : path, true] as const).concat(docker ? [[dockerFiles, true]] : [])),
    dirs: Object.fromEntries([...inputs.dirs, ...[...packages, ...below].map(path => `${path}/**`)].map(path => [path, true] as const)),
    // A container may have read the commit's name too, which counts for a check that may ship under it (`changesFor`).
    ...(raw.answers || docker ? { answers: { ...raw.answers, ...(docker ? { "its commit": "" } : {}) } } : {}),
  }
  return reads
}

export const noTrace = "no trace"
export const tooManyFiles = "more than a record holds"
/** Where most of `paths` are, for people: `, most in .effect-ci/cache/pnpm`. Also runs in a Container, from its text. */
export const mostIn = (paths: ReadonlyArray<string>): string => {
  const counts = new Map<string, number>()
  for (const path of paths) { const folder = path.split("/").slice(0, -1).slice(0, 3).join("/"); counts.set(folder, (counts.get(folder) ?? 0) + 1) }
  const [folder] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? []
  return folder ? `, most in ${folder}` : ""
}
/** Run in a Container that has no summary of what a check read, and more than the host reads back: says so in `trace`'s place. `$f` are the records. */
export const sayTooMany = (root: string, trace: string): string =>
  `cat $f 2>/dev/null | node -e ${quote(`const mostIn = ${String(mostIn)}, root = process.argv[1] + "/", files = new Set([...require("fs").readFileSync(0, "utf8").matchAll(/"([^"]+)"/g)].map(match => match[1]).filter(path => path.startsWith(root)).map(path => path.slice(root.length)))
require("fs").writeFileSync(process.argv[2], JSON.stringify({ incomplete: "it and its install read or wrote " + files.size + " files" + mostIn([...files]) + ", ${tooManyFiles}" }))`)} ${quote(root)} ${quote(trace)}`

/** What is kept of what a check read: its record, or why there is none. */
export interface ReadsSummary {
  readonly reads?: PackedReads
  /** Why there is no record. */
  readonly unknown?: string
  /** The trace's own word for why it isn't whole. */
  readonly incomplete?: string
  /** The exact versions of the tools it ran with, by name: `node`, `pnpm`, `git`. The check's own Container says them, after
   * the project's code ran there: they are only shown, and decide nothing. */
  readonly tools?: Readonly<Record<string, string>>
  /** How big the pack of all it wrote is, or why there is none. */
  readonly files?: { readonly size: number } | { readonly no: string }
  /** Its Vite+ commands, or why their results count for no other run. */
  readonly tasks?: ReturnType<typeof sharedTasksOf>
}
export const keptReads = (root: string, cwd: string, trace: RawTrace | undefined, before: CheckoutBefore | undefined): ReadsSummary => {
  if (!trace) return { unknown: noTrace }
  if (trace.incomplete) return { unknown: trace.incomplete, incomplete: trace.incomplete }
  const reads = before ? readsOf(root, cwd, trace, before) : "its checkout's untracked files aren't known"
  if (typeof reads === "string") return { unknown: reads }
  const packed = packReads(reads)
  return packed ? { reads: packed } : { unknown: `it read ${Object.keys(reads.files).length} files${mostIn(Object.keys(reads.files))}, ${tooManyFiles}` }
}

/** Where a Container leaves a check's `ReadsSummary`: beside its trace. */
export const readsFile = (trace: string) => `${trace}.reads`
/** The CLI's own file that writes it, as a shell word. Without that file (an older CLI), nothing does. */
export const summarizer = `"$(dirname "$(readlink -f "$(command -v effect-ci)")" 2>/dev/null)/check-reads-main.js"`
/** Starts the helper that looks at the checkout for the CLI beside its trace, once the CLI asks (@effect-ci/ci's folder-look.ts), and ends it: an older bash that didn't wait for it says "Terminated" in the check's output. An older CLI has none. */
export const startLook = `look=; m="$(dirname "$(readlink -f "$(command -v effect-ci)")" 2>/dev/null)/folder-look-main.js"; if [ -f "$m" ] && l=$(mktemp -d) && mkfifo "$l/ask" "$l/answer"; then (read -r _ < "$l/ask" && exec node "$m" "$l") </dev/null >/dev/null 2>&1 & look=$!; export EFFECT_CI_LOOK="$l"; fi; `
export const endLook = `[ -z "$look" ] || { { kill "$look"; wait "$look"; } 2>/dev/null; rm -rf "$EFFECT_CI_LOOK"; unset EFFECT_CI_LOOK; }; `
export const summaryText = ({ reads, ...summary }: ReadsSummary): string =>
  JSON.stringify({ version: 1, ...summary, ...(reads ? { reads: Buffer.from(reads).toString("base64") } : {}) })
/** Undefined for anything else than a whole summary. */
export const summaryOf = (text: string | undefined): ReadsSummary | undefined => {
  if (!text || text.length > 2 * packedLimit) return undefined
  try {
    const { version, reads, unknown, incomplete, tools, files, tasks } = JSON.parse(text) as Record<string, unknown>
    if (version !== 1 || (typeof reads === "string") === (typeof unknown === "string")) return undefined
    const ran = Object.entries(tools ?? {}).filter((entry): entry is [string, string] => /^[a-z0-9.+-]{1,30}$/.test(entry[0]) && typeof entry[1] === "string" && /^[\w.+:~-]{1,60}$/.test(entry[1])).slice(0, 30)
    const { size, no } = (files ?? {}) as Record<string, unknown>
    const known = { ...(tasks ? { tasks: tasks as NonNullable<ReadsSummary["tasks"]> } : {}), ...(ran.length ? { tools: Object.fromEntries(ran) } : {}), ...(Number.isSafeInteger(size) && size as number > 0 && size as number <= keptLimit ? { files: { size: size as number } } : typeof no === "string" ? { files: { no: no.slice(0, 300) } } : {}) }
    return typeof reads === "string" ? { ...known, reads: new Uint8Array(Buffer.from(reads, "base64")) }
      : { ...known, unknown: String(unknown).slice(0, 500), ...(typeof incomplete === "string" ? { incomplete: incomplete.slice(0, 500) } : {}) }
  } catch { return undefined }
}
