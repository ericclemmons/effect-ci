/**
 * `ci ssh <check>`: the last push's check again, on its host, and a shell in its machine when it fails.
 * The host runs it and keeps the machine open (apps/effect-ci/src/ssh.ts); Cloudflare's `cf` connects, with the sign-in it has.
 */
import { spawn } from "node:child_process"
import type { SshSays, SshStarted } from "@effect-ci/app/ssh"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { parseEvents, type RunEvent } from "./profile.ts"

export const sshHelp = `ci ssh <check>                    Run a check of your last push again, and get a shell in its machine when it fails
ci ssh <check> -- <command>       The same for one command: its output, and its exit code

It runs the same commit again, alone. When it passes this time, there is nothing to open: exit 0.
The machine stays 2 minutes after you leave, so the next ci ssh is right back in it, and an hour at most.
A shell where nothing is typed for 10 minutes counts as left.

No secret is set in there. A check that uses some runs again only with --yes, as what it does with them
happens again too. One that deploys, or waits for an approval, isn't opened. Nothing in there counts:
no result, no cache.

--yes                    The check uses secrets: run it again all the same
--to <git remote>        The host's Git remote
--env-file <path>        Host settings from a file: ci --env-file <path> ssh <check>
--format=text|json       Output format; json holds a command's output too

It connects with Cloudflare's own CLI: npm i -g cf, then cf auth login.`

/** `usage`, or something that isn't there: a sign-in, a tool, the host. */
export class SshFailure extends Data.TaggedError("SshFailure")<{ readonly message: string; readonly usage?: true; readonly refused?: true }> {}
const no = (message: string, more: { readonly usage?: true; readonly refused?: true } = {}) => Effect.fail(new SshFailure({ message, ...more }))

export interface Ran { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
export interface SshDependencies {
  readonly origin: string
  readonly headers: () => Promise<HeadersInit>
  readonly repo: string
  readonly branch: string
  /** This checkout's commit and those before it, newest first. */
  readonly commits: ReadonlyArray<string>
  /** Runs `cf`. `capture`: its output comes back and isn't shown. Undefined: there is no `cf`. */
  readonly cf?: (args: ReadonlyArray<string>, options: { readonly capture: boolean; readonly account?: string }) => Effect.Effect<Ran | undefined>
  /** Progress, for people: never on stdout, which is the command's. */
  readonly note?: (line: string) => void
  readonly terminal?: boolean
  readonly fetch?: typeof fetch
}
export interface SshOptions { readonly check: string; readonly command: ReadonlyArray<string>; readonly yes: boolean; /** Keep the command's output for the result. */ readonly capture: boolean }
export interface SshResult { readonly check: string; readonly commit: string; readonly run: string; readonly passed: boolean; readonly exitCode: number; readonly stdout?: string; readonly stderr?: string }

const runCf: NonNullable<SshDependencies["cf"]> = (args, { capture, account }) => Effect.callback(resume => {
  const child = spawn("cf", [...args], { stdio: capture ? ["inherit", "pipe", "pipe"] : "inherit", env: { ...process.env, ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}) } })
  const out: Buffer[] = [], err: Buffer[] = []
  child.stdout?.on("data", (chunk: Buffer) => out.push(chunk))
  child.stderr?.on("data", (chunk: Buffer) => err.push(chunk))
  // Ctrl-C belongs to what runs over there.
  const stay = () => undefined
  process.on("SIGINT", stay)
  const over = (ran: Ran | undefined) => { process.off("SIGINT", stay); resume(Effect.succeed(ran)) }
  child.on("error", () => over(undefined))
  child.on("close", (code, signal) => over({ exitCode: code ?? (signal ? 130 : 1), stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }))
})

const Accounts = Schema.fromJsonString(Schema.Struct({ accounts: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))) }))
/** The accounts `cf` is signed in to. */
const accountsOf = (cf: NonNullable<SshDependencies["cf"]>) => Effect.gen(function* () {
  const version = yield* cf(["--version"], { capture: true })
  if (!version) return yield* no("ci ssh connects with Cloudflare's own CLI, which isn't here:\n  npm i -g cf\n  cf auth login")
  // Those before 1.0.0 connect only with SSH keys, and say "Unexpected server response: 400".
  if (/^(?:0\.|1\.0\.0-)/m.test(version.stdout)) return yield* no(`cf ${version.stdout.trim()} is too old: ci ssh needs 1.0.0 or later\n  npm i -g cf`)
  const ran = yield* cf(["auth", "whoami"], { capture: true })
  if (!ran) return yield* no("cf didn't start")
  const accounts = Option.getOrUndefined(Schema.decodeOption(Accounts)(ran.stdout))?.accounts ?? []
  if (!accounts.length) return yield* no("ci ssh connects with Cloudflare's own CLI, which isn't signed in:\n  cf auth login")
  return accounts.map(({ id }) => id)
})

type Says = SshSays | { readonly is: "passed" } | { readonly is: "failed"; readonly message: string }
const says = new Set(["refused", "open", "closed"]), ended = /^workflow_(completed|errored|terminated)$/
const outputOf = (event: RunEvent): unknown => typeof event.output === "string" ? Option.getOrUndefined(Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(event.output)) : event.output
/** What an event of a `ci ssh` run says. The host's steps are `ssh:open-1`, after `<image>:` in a project's own image. */
export const saidBy = (event: RunEvent): Says | undefined => {
  if (event.type === "workflow_completed") return { is: "passed" }
  if (ended.test(event.type)) return { is: "failed", message: (event as { readonly error?: { readonly message?: string } }).error?.message ?? "its run was stopped" }
  if (event.type !== "step_completed" || !/^(?:[^:["]+:)?ssh:[a-z]+-\d+$/.test(event.stepName ?? "")) return undefined
  const said = outputOf(event) as SshSays | undefined
  return said && says.has(said.is) ? said : undefined
}
/** Why the check failed, in the lines its push would show. */
const failureOf = (event: RunEvent): ReadonlyArray<string> => event.type === "step_completed" && /^(?:[^:["]+:)?check:"/.test(event.stepName ?? "")
  ? (outputOf(event) as { readonly failure?: { readonly lines?: ReadonlyArray<string> } } | undefined)?.failure?.lines ?? [] : []

/** Follows a run until its machine is open, or it says there is none to open. */
const follow = (deps: SshDependencies, run: string, note: (line: string) => void) => Effect.tryPromise({
  try: async (): Promise<Says> => {
    let last: Says | undefined
    const shown = new Set<string>()
    for (let quiet = 0; quiet < 30;) {
      const response = await (deps.fetch ?? fetch)(`${deps.origin}/runs/${run}/events`, { headers: await deps.headers(), redirect: "error" }).catch(() => undefined)
      const reader = response?.ok ? response.body?.pipeThrough(new TextDecoderStream()).getReader() : undefined
      let heard = false
      for (let buffer = ""; reader;) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const reading = reader.read().catch(() => ({ done: true, value: undefined }))
        // An open machine may be closed again further on in the stream: the run was there before.
        const next = last?.is === "open" ? await Promise.race([reading, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 500) })]) : await reading
        clearTimeout(timer)
        const lines = `${buffer}${next?.value ?? ""}`.split("\n")
        buffer = !next || next.done ? "" : lines.pop()!
        for (const event of parseEvents(lines.join("\n"))) {
          heard = true
          for (const line of failureOf(event)) if (!shown.has(line)) { shown.add(line); note(`  ${line}`) }
          const said = saidBy(event)
          // The run fails after its machine closed, as its check did.
          if (said && !(said.is === "failed" && last)) last = said
        }
        if (last && last.is !== "open" || !next) { void reader.cancel().catch(() => undefined); return last! }
        if (next.done) break
      }
      if (last) return last
      quiet = heard ? 0 : quiet + 1
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    return { is: "failed", message: "the host stopped saying how it goes" }
  },
  catch: error => new SshFailure({ message: `Couldn't follow its run: ${String(error)}` }),
})

export const ssh = (deps: SshDependencies, { check, command, yes, capture }: SshOptions): Effect.Effect<SshResult, SshFailure> => Effect.gen(function* () {
  const note = deps.note ?? (line => console.error(line)), cf = deps.cf ?? runCf
  if (!command.length && !(deps.terminal ?? !!(process.stdin.isTTY && process.stdout.isTTY)))
    return yield* no(`There is no terminal here for a shell. Run one command in it: ci ssh ${check} -- <command>`, { usage: true })
  // Before anything runs: a machine that nobody can get into costs the same.
  const accounts = yield* accountsOf(cf)
  const ask = Effect.tryPromise({
    try: async () => {
      const headers = new Headers(await deps.headers())
      headers.set("content-type", "application/json")
      const response = await (deps.fetch ?? fetch)(`${deps.origin}/ssh`, { method: "POST", headers, redirect: "manual", signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ repo: deps.repo, branch: deps.branch, commits: deps.commits, check, accounts, ...(yes ? { yes } : {}) }) })
      return { status: response.status, answer: await response.json().catch(() => ({})) as Partial<SshStarted> & { readonly message?: string } }
    },
    catch: () => new SshFailure({ message: `Couldn't reach ${deps.origin}` }),
  }).pipe(Effect.flatMap(({ status, answer: { run, commit, message, joined } }) => run && commit ? Effect.succeed({ run, commit, joined })
    : no(message ?? (status === 404 ? "This host is older than ci ssh. Update it: ci setup" : `The host answered ${status}. Signed in? ci login ${deps.origin}`))))
  let started = yield* ask, before = ""
  for (;;) {
    const { run, commit, joined } = started
    if (run !== before) note(joined ? `${check} of ${commit.slice(0, 7)}: in the run that goes already` : `${check} of ${commit.slice(0, 7)} runs again: ${deps.origin}/runs/${run}`)
    const said = yield* follow(deps, run, note), done = { check, commit, run }
    if (said.is === "refused") return yield* no(said.message, { refused: true })
    if (said.is === "failed") return yield* no(`${check} couldn't be opened: ${said.message}`)
    if (said.is === "passed") return { ...done, passed: true, exitCode: 0 }
    if (said.is === "closed") {
      // Its machine just closed: another one, once that run is over.
      if (!joined || before && before !== run) return yield* no(`${check}'s machine closed before you got in: run it again`)
      before = run
      yield* Effect.sleep("2 seconds")
      started = yield* ask
      if (started.run !== run) started = { ...started, joined: undefined }
      continue
    }
    note(`${check} failed. ${command.length ? "In its machine:" : "You're in its machine. It stops 2 minutes after you leave or 10 after you last typed, and an hour after it opened."}`)
    if (said.unset.length) note(`${said.unset.join(", ")} ${said.unset.length > 1 ? "aren't" : "isn't"} set here`)
    const ran = yield* cf(["containers", "ssh", said.container, "--", said.shell, ...command], { capture, ...(said.account ? { account: said.account } : {}) })
    if (!ran) return yield* no("cf didn't start")
    return { ...done, passed: false, exitCode: ran.exitCode, ...(capture ? { stdout: ran.stdout, stderr: ran.stderr } : {}) }
  }
})
