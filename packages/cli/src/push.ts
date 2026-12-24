import { execFileSync, spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { parseEnv } from "node:util"
import { dropTyped, pushAnsweredOf, pushApprovalOf, type PushApproval } from "./approvals.ts"
import { installGitCredentialHelper } from "./git-credential.ts"
import { traceGit, type GitTrace } from "./git-trace.ts"
import { callsHeader, callsLine, PushClock, type PushedChecks, type PushTimes } from "./push-times.ts"
import { cloneHost, hostRepoName, projectHost } from "./project-host.ts"

/** The host is the Git remote: https://<host>/git/<repo>.git. It keeps the
 * repository in its own Cloudflare Artifacts namespace, mints the storage tokens
 * itself, streams each pushed commit's run back as `remote:` lines, and moves the
 * default branch only to a commit that passed. */
export interface HostRemote {
  readonly remote: string
  readonly repo: string
}

const hostGitPath = /^\/git\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git$/

export const hasGitRemote = (root: string, name: string): boolean => {
  try { execFileSync("git", ["remote", "get-url", name], { cwd: root, stdio: "ignore" }); return true }
  catch { return false }
}

const remoteUrl = (root: string, name: string): string | undefined => {
  try { return execFileSync("git", ["remote", "get-url", name], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() }
  catch { return undefined }
}

/** `name` when it is this host's Git URL. */
export const hostRemote = (root: string, name: string, hostOrigin: string): HostRemote | undefined => {
  const remote = remoteUrl(root, name)
  if (!remote) return undefined
  try {
    const url = new URL(remote)
    const repo = url.origin === hostOrigin ? hostGitPath.exec(url.pathname)?.[1] : undefined
    return repo ? { remote: `${url.origin}${url.pathname}`, repo } : undefined
  } catch { return undefined }
}

const git = (root: string, ...args: ReadonlyArray<string>): string | undefined => {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined }
  catch { return undefined }
}

/** The host's Git URL for a project: the remote it already has, or its own name on the host. */
export const projectRemote = (root: string, hostOrigin: string): HostRemote =>
  hostRemote(root, "origin", hostOrigin) ?? hostRemote(root, "cloudflare", hostOrigin) ??
    { remote: `${hostOrigin}/git/${hostRepoName(root)}.git`, repo: hostRepoName(root) }

/** Where a push from `cwd`'s project goes; undefined outside a Git repository. */
export const pushUrl = (cwd: string, hostOrigin: string): string | undefined => {
  const root = git(cwd, "rev-parse", "--show-toplevel")
  return root ? projectRemote(root, hostOrigin).remote : undefined
}

/** What `cwd`'s project is called on `host`, by the remote it has there; on a host never set up from here, by its own name. */
export const hostRepository = (cwd: string, host: string): string | undefined => {
  const root = git(cwd, "rev-parse", "--show-toplevel"), file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "effect-ci", `${host}.env`)
  if (!root) return undefined
  const url = existsSync(file) ? parseEnv(readFileSync(file, "utf8")).EFFECT_CI_REMOTE_URL : undefined
  return projectRemote(root, url ? new URL(url).origin : "").repo
}

/** `ci setup` in a project: the host builds its image (tools and dependencies) from the commit it landed
 * last, in the background. The push that asks for it holds an empty commit: no source leaves
 * this machine. The image is a shortcut: without it each check installs, so nothing here fails setup. */
export const buildProjectImage = async (cwd: string, hostOrigin: string, log: (line: string) => void,
  push: typeof gitPush = gitPush): Promise<void> => {
  const root = git(cwd, "rev-parse", "--show-toplevel")
  if (!root) return log("Not in a Git repository: run ci setup in your project to build its image. Until then each check installs.")
  const tree = git(root, "hash-object", "-w", "-t", "tree", "--stdin")
  const empty = tree && git(root, "-c", "user.name=effect-ci", "-c", "user.email=effect-ci@localhost", "-c", "commit.gpgSign=false", "commit-tree", tree, "-m", "ci setup")
  if (!empty) return log("Git couldn't ask the host for the project's image. The next commit that lands builds it.")
  const target = projectRemote(root, hostOrigin)
  log(`Asking the host for ${target.repo}'s image, with its tools and dependencies.`)
  const result = await pushUntilFound(() => push(root, target, [`${empty}:refs/effect-ci/setup/${Date.now().toString(36)}`], hostGitEnvironment(hostOrigin), true), undefined, log)
  if (result.status !== 0) log("The host couldn't be asked for the image. The next commit that lands builds it; until then each check installs.")
}

/** Add `name` as the host's Git URL for `repo`. */
export const useHostRemote = (root: string, name: string, hostOrigin: string, repo: string): HostRemote => {
  const remote = `${hostOrigin}/git/${repo}.git`
  execFileSync("git", ["remote", "add", name, remote], { cwd: root })
  return { remote, repo }
}

/** Point the project at `cwd` at the host set up for it: its `cloudflare` remote. Returns the remote it added,
 * nothing outside a repository, or when the project has a host or another `cloudflare` remote already. */
export const linkProject = (cwd: string, hostOrigin: string): string | undefined => {
  const root = git(cwd, "rev-parse", "--show-toplevel")
  if (!root || projectHost(root) || hasGitRemote(root, "cloudflare")) return undefined
  return useHostRemote(root, "cloudflare", hostOrigin, hostRepoName(root)).remote
}

/** Removes the project's `cloudflare` remote when it points at a host that is gone. */
export const unlinkProject = (cwd: string, hostOrigin: string): boolean => {
  if (cloneHost(git(cwd, "config", "--get", "remote.cloudflare.url")) !== hostOrigin) return false
  execFileSync("git", ["remote", "remove", "cloudflare"], { cwd, stdio: "ignore" })
  return true
}

/** Git signs in to the host through `ci git-credential` (installed for the
 * host's origin if it isn't yet), so `ci push` and plain `git push` are one path. */
export const hostGitEnvironment = (hostOrigin: string, install: (origin: string) => boolean = installGitCredentialHelper): NodeJS.ProcessEnv => {
  install(hostOrigin)
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" }
}

export interface PushResult {
  readonly status: number
  /** What the host said (`remote: effect-ci: …`), without the prefix. */
  readonly lines: ReadonlyArray<string>
  /** Git said the repository was not found. The host creates a repository on its first
   * push, so on a push this is transient (a new host or namespace not serving yet). */
  readonly notFound?: boolean
  /** The approvals the pushed run asked for. */
  readonly approvals: ReadonlyArray<PushApproval>
  /** Where the push's own time went. A host that is older than this CLI doesn't say. */
  readonly times?: PushTimes
  /** What its checks did. An older host doesn't say. */
  readonly checks?: PushedChecks
}

/** The project's default branch, which a host's new repository protects for good. Origin is asked: a clone keeps the
 * default branch it was made with, also after the project renamed it. Without an answer it is a guess (`?master`), with what the clone says when that is
 * another (`?main develop`). */
export const projectDefaultBranch = (root: string, refspecs: ReadonlyArray<string>, host?: string): string | undefined => {
  const exists = (ref: string) => git(root, "rev-parse", "--verify", "--quiet", ref) !== undefined
  const names = ["main", "master"], origin = hasGitRemote(root, "origin")
  /** The project has another home, which may call its default branch something else. */
  const elsewhere = (git(root, "remote") ?? "").split("\n").some(name => name && !hostRemote(root, name, host ?? ""))
  if (origin) try {
    const listed = execFileSync("git", ["ls-remote", "--symref", "origin", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: `${process.env.GIT_SSH_COMMAND ?? git(root, "config", "core.sshCommand") ?? "ssh"} -oBatchMode=yes` } })
    const branch = listed.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1]
    if (branch) return branch
  } catch { /* It can't be reached, or is empty. */ }
  const pushed = names.find(name => refspecs.some(refspec => refspec.endsWith(`:refs/heads/${name}`)))
  const cloned = clonedDefaultBranch(root)
  if (pushed) return `${elsewhere ? "?" : ""}${pushed}${elsewhere && cloned && cloned !== pushed ? ` ${cloned}` : ""}`
  if (cloned && exists(`refs/remotes/origin/${cloned}`)) return `?${cloned}`
  const here = names.filter(name => exists(`refs/heads/${name}`) || exists(`refs/remotes/origin/${name}`))
  return here[0] && `${elsewhere || here.length > 1 ? "?" : ""}${here[0]}`
}
/** What this clone says is origin's default branch: read without asking origin, so it may be old. */
export const clonedDefaultBranch = (root: string) => git(root, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")?.replace("refs/remotes/origin/", "")

/** Answers a request while Git keeps running: Git's stdin is not the terminal's. */
export type OnPushApproval = (approval: PushApproval, signal: AbortSignal,
  /** Other output came after the lines that introduced it: another request's prompt, or another run's lines. */
  waited: boolean,
  /** The person typed an answer here. */
  typed: () => void) => Promise<unknown>

/** Reads the host's lines as they come, in place of the terminal. Its signal stops the push. */
export interface PushReader { readonly line: (line: string) => void; readonly signal: AbortSignal }

/** `git push <remote> <refspecs>`, showing Git's own output (text) and collecting the host's lines.
 * The host's approval lines go to `onApproval`, one at a time; an answer from elsewhere aborts its own, and Git's exit the one asking.
 * One that isn't `watched` ends once its run only waits for a person, as a plain `git push` without a terminal does. */
export const gitPush = async (root: string, target: HostRemote, refspecs: ReadonlyArray<string>, env: NodeJS.ProcessEnv,
  show: boolean, onApproval?: OnPushApproval, watched = true, reader?: PushReader): Promise<PushResult> => {
  // `?`: a host without this repository says so instead of creating it. Only then is origin asked for the project's default branch.
  // One that has it says when the branch this clone calls the default isn't the protected one.
  const attempt = async (branchOf: () => string | undefined, before?: PushClock) => {
    const clock = new PushClock()
    // Beside the question for the branch, so the push hardly waits for it.
    const tracing = traceGit(root, env, line => clock.line(line)), branch = branchOf()
    return { clock, result: await pushOnce(root, target, refspecs, env, show, onApproval, watched, branch, clock, await tracing, before, reader) }
  }
  const { clock, result } = await attempt(() => `? ${clonedDefaultBranch(root) ?? ""}`.trim())
  return result.notFound && !result.lines.length ? (await attempt(() => projectDefaultBranch(root, refspecs, new URL(target.remote).origin), clock)).result : result
}

const pushOnce = (root: string, target: HostRemote, refspecs: ReadonlyArray<string>, env: NodeJS.ProcessEnv,
  show: boolean, onApproval: OnPushApproval | undefined, watched: boolean, branch: string | undefined, clock: PushClock, trace?: GitTrace, before?: PushClock, reader?: PushReader): Promise<PushResult> => new Promise((resolve, reject) => {
  const child = spawn("git", [...(branch ? ["-c", `http.${target.remote}.extraHeader=effect-ci-default-branch: ${branch.split(" ").map(name => name.startsWith("?") ? `?${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)).join(" ")}`] : []),
    "-c", `http.${target.remote}.extraHeader=${callsHeader}: 1`, "push", watched ? "--progress" : "--no-progress", target.remote, ...refspecs], { cwd: root, env: trace?.environment ?? env, stdio: ["ignore", "pipe", "pipe"] })
  reader?.signal.addEventListener("abort", () => child.kill())
  const lines: string[] = []
  const approvals: PushApproval[] = []
  const stop = new AbortController()
  /** Each request this terminal may answer: `typed` once it did, `said` once the host told of an answer. */
  const asking = new Map<string, { readonly ends: AbortController; typed?: true; said?: string }>()
  const say = (line: string) => {
    if (show) process.stderr.write(`remote: effect-ci: ${line}\n`)
    shown++
    lines.push(line)
  }
  /** A question's lines, until the marker after them: the prompt of an earlier question may be open. */
  let question: string[] | undefined
  const showQuestion = () => {
    for (const segment of question ?? []) { if (show) process.stderr.write(segment); shown++ }
    question = undefined
  }
  let answering: Promise<unknown> = Promise.resolve()
  let unanswered = 0
  let shown = 0
  let buffer = ""
  // One line with its ending, so Git's progress (`\r`) shows as Git wrote it.
  let notFound = false
  const read = (segment: string) => {
    if (/^fatal: repository '[^']*' not found/.test(segment)) {
      notFound = true
      if (branch === "?" || branch?.startsWith("? ")) return
    }
    const line = segment.replace(/\r?\n$|\r$/, "").match(/^remote: effect-ci: (.*?)\s*$/)?.[1]
    if (line?.startsWith(callsLine)) return clock.host(line.slice(callsLine.length))
    const answered = line === undefined ? undefined : pushAnsweredOf(line)
    if (answered) {
      const here = asking.get(answered.url)
      here?.ends.abort()
      if (!answered.said) return
      // Its own answer, which it says itself: unless the host then refuses it, as somebody else was first.
      if (here?.typed) here.said = answered.said
      // `ci approve` says what it answered.
      else if (!reader) say(answered.said)
      return
    }
    const approval = line === undefined ? undefined : pushApprovalOf(line)
    if (!approval) {
      if (line?.startsWith("⏸ Approval requested: ")) { showQuestion(); question = [] }
      if (question && line !== undefined && /^(?:⏸| {2})/.test(line)) {
        question.push(segment)
        lines.push(line)
        return reader?.line(line)
      }
      showQuestion()
      // The waterfall says it (index.ts).
      if (show && !(line?.startsWith("CI ") && clock.checks())) process.stderr.write(segment)
      shown++
      if (line !== undefined) { lines.push(line); reader?.line(line) }
      return
    }
    // By its route, which names the run: a request id names only the workflow and step, so a branch's
    // run and main's run of the same step share it.
    if (approvals.some(({ url }) => url === approval.url)) return showQuestion()
    approvals.push(approval)
    if (!onApproval || approval.left) return showQuestion()
    // One question at a time: `onApproval` shows a waiting one at its turn, never on another's open prompt.
    if (unanswered) question = undefined
    else showQuestion()
    const waited = unanswered++ > 0
    const introduced = shown
    const here: { readonly ends: AbortController; typed?: true; said?: string } = { ends: new AbortController() }
    const signal = AbortSignal.any([stop.signal, here.ends.signal])
    asking.set(approval.url, here)
    answering = answering.then(async () => {
      if (signal.aborted) return
      const decision = await onApproval(approval, signal, waited || shown > introduced, () => { here.typed = true })
      if (here.ends.signal.aborted && !here.typed && show && process.stdin.isTTY && process.stdout.isTTY) await dropTyped(stop.signal)
      return decision
    }).catch(() => undefined).then(decision => {
        unanswered--
        if (decision) return
        delete here.typed
        if (here.said) say(here.said)
      })
  }
  child.stdout.on("data", chunk => { if (show) process.stdout.write(chunk) })
  // Decoded across chunks, so a character split between two reads stays whole.
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk: string) => {
    buffer += chunk
    const segments = buffer.split(/(?<=\n|\r(?!\n))/)
    buffer = /[\r\n]$/.test(segments.at(-1) ?? "") ? "" : segments.pop() ?? ""
    segments.forEach(read)
  })
  child.on("error", error => { void trace?.close(); reject(error) })
  child.on("close", async status => {
    if (buffer) read(buffer)
    showQuestion()
    stop.abort()
    await trace?.close()
    const times = clock.times(before), checks = clock.checks()
    void answering.then(() => resolve({ status: status ?? 1, lines, approvals, ...(times ? { times } : {}), ...(checks ? { checks } : {}), ...(notFound ? { notFound } : {}) }))
  })
})

/** Fetch one ref from the host, so ancestry can be checked locally. */
export const gitFetch = (root: string, target: HostRemote, ref: string, env: NodeJS.ProcessEnv): string | undefined => {
  try {
    execFileSync("git", ["fetch", "--quiet", target.remote, ref], { cwd: root, env, stdio: "ignore" })
    return execFileSync("git", ["rev-parse", "FETCH_HEAD"], { cwd: root, encoding: "utf8" }).trim()
  } catch { return undefined }
}

/** The host's default branch (the protected one), and where it and each of `branches` is, in one request; undefined when Git could not read the remote.
 * Git's version 2 protocol asks what the host can do first, and then for the branches: 1.2 s on a live host, not 0.7 s. */
export const remoteHead = (root: string, target: HostRemote, env: NodeJS.ProcessEnv, branches: ReadonlyArray<string> = []):
  { readonly defaultBranch?: string; readonly at: (branch: string) => string | undefined } | undefined => {
  try {
    const listed = execFileSync("git", ["-c", "protocol.version=0", "ls-remote", "--symref", target.remote, "HEAD", ...branches.map(branch => `refs/heads/${branch}`)], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    const defaultBranch = listed.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1]
    const refs = new Map(listed.split("\n").map(line => line.split("\t")).map(([commit = "", ref = ""]) => [ref, commit]))
    return { ...(defaultBranch ? { defaultBranch } : {}), at: branch => refs.get(`refs/heads/${branch}`) ?? (branch === defaultBranch ? refs.get("HEAD") : undefined) }
  } catch { return undefined }
}

/** Push again while Git says "not found" and the host has said nothing: the host creates the
 * repository on push, so that answer only means it is not serving yet. */
export const pushUntilFound = async (push: () => Promise<PushResult>, wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log: (line: string) => void = line => process.stderr.write(`${line}\n`), delays: ReadonlyArray<number> = [3000, 5000, 10_000, 15_000, 20_000]): Promise<PushResult> => {
  for (const delay of delays) {
    const result = await push()
    if (result.status === 0 || !result.notFound || result.lines.length) return result
    log(`effect-ci: the host is not serving this repository yet; pushing again in ${delay / 1000}s`)
    await wait(delay)
  }
  return push()
}
