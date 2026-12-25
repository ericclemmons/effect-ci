import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import type { LocalApprovalLinks } from "./approval-links.ts"

export const approvalEnvironmentName = CIInternal.approvalEnvironmentName
export const approvalEnvironmentNames = CIInternal.approvalEnvironmentNames
export const approvalId = CIInternal.approvalId

const decisionOf = (value: string | undefined): CI.ApprovalDecision | undefined => {
  const normalized = value?.trim().toLowerCase()
  if (normalized === "true" || normalized === "approved") return "approved"
  if (normalized === "false" || normalized === "rejected") return "rejected"
  return undefined
}

/** The approval's own decision (`EFFECT_CI_APPROVAL_<TITLE>`) wins, then its step's
 * (`EFFECT_CI_APPROVAL_<STEP>`); `EFFECT_CI_APPROVAL` answers every request. A bare
 * step id answers as the step only, for callers that know no title. */
export const environmentDecision = (environment: NodeJS.ProcessEnv,
  request: string | { readonly stepId: string; readonly title: string }): CI.ApprovalDecision | undefined =>
  environmentAnswer(environment, request)?.decision

/** The decision, and the variable that gave it. */
const environmentAnswer = (environment: NodeJS.ProcessEnv,
  request: string | { readonly stepId: string; readonly title: string }): { readonly decision: CI.ApprovalDecision; readonly via: string } | undefined => {
  const names = typeof request === "string" ? [approvalEnvironmentName(request)] : approvalEnvironmentNames(request)
  for (const name of [...names, "EFFECT_CI_APPROVAL"]) {
    const decision = decisionOf(environment[name])
    if (decision) return { decision, via: name }
  }
  return undefined
}

export const approvalRequestMarker = CIInternal.approvalRequestMarker

/** Requests a hosted run reported for the host to ask: the host asks them, so they are no error. */
export const hostedApprovals = CIInternal.hostedApprovals

/** A decision bound to other requests (the host showed the approver those) answers nothing: the
 * request is asked again. On a host each decision is bound. */
const boundDecision = (environment: NodeJS.ProcessEnv,
  request: { readonly stepId: string; readonly title: string; readonly key: string }) => {
  const bound = environment[CIInternal.approvedRequestEnvironmentName(request.stepId)]
  const counts = bound === undefined ? environment.EFFECT_CI_HOSTED_APPROVALS !== "1" : bound.split(",").includes(request.key)
  return counts ? environmentAnswer(environment, request) : undefined
}

export interface HostedApprovalRequest {
  readonly stepId: string
  readonly title: string
  readonly summary: string
  /** The request's hash: the host binds its decision to it. */
  readonly key: string
  readonly approveLabel?: string
  readonly rejectLabel?: string
  /** The channel of the workflow's `Slack.layer`. */
  readonly slack?: string
}

/** What a terminal prompt needs to ask; both hosted and local requests have it. */
export interface PromptableApproval {
  readonly title: string
  readonly summary: string
  readonly approveLabel?: string
  readonly rejectLabel?: string
  readonly command?: ReadonlyArray<string>
}

export type ApprovalPrompt = (approval: PromptableApproval, signal: AbortSignal) => Promise<CI.ApprovalDecision>

/** Decisions come from the environment. Without one, an interactive local run asks
 * through `prompt`, one request at a time so parallel steps do not interleave. With
 * `links` (a run with notifiers), the request also gets signed approval links, and
 * the first answer wins: the terminal or a link. A hosted run (the host sets
 * EFFECT_CI_HOSTED_APPROVALS=1) reports the request and stops; the host waits for
 * the decision without a container and runs again with EFFECT_CI_APPROVAL_<STEP>,
 * which still answers every approval in that step. */
export const environmentApprovalHandler = (
  environment: NodeJS.ProcessEnv = process.env,
  prompt?: ApprovalPrompt,
  /** The command an agent reruns with the decision, such as `ci run deploy`. */
  rerun = "ci run",
  links?: () => Promise<LocalApprovalLinks>,
  /** Where the host posts the question. */
  slack?: string,
): CI.ApprovalHandler => {
  let queue: Promise<unknown> = Promise.resolve()
  const hosted = environment.EFFECT_CI_HOSTED_APPROVALS === "1"
  const linked = new Map<string, LocalApprovalLinks>()
  const ask = (request: CI.ApprovalRuntimeRequest, signal: AbortSignal): Promise<CI.ApprovalDecision> => {
    // Yield a turn first: a rejection that ends the run interrupts the waiting steps before they ask.
    const answer = queue.then(() => new Promise((resolve) => setImmediate(resolve)))
      .then(() => signal.aborted ? "rejected" as const : prompt!(request, signal))
    queue = answer.catch(() => undefined)
    return answer
  }
  return {
    // Only on this machine: a hosted run (EFFECT_CI_HOSTED_APPROVALS) never runs one.
    runsCommands: !hosted,
    ...(links && !hosted ? {
      links: (request: CI.ApprovalRuntimeRequest) => Effect.suspend(() => {
        if (request.command || boundDecision(environment, request)) return Effect.undefined
        return Effect.tryPromise({
          try: async () => {
            const host = await links()
            const minted = await host.mint(request)
            linked.set(request.requestId, host)
            return minted
          },
          catch: (error) => error instanceof Error ? error.message : String(error),
        }).pipe(Effect.catch((message) => Effect.sync(() => {
          process.stderr.write(`⚠ approval links are unavailable: ${message}\n`)
          return undefined
        })))
      }),
    } : {}),
    request: (request) => Effect.suspend(() => {
      const answer = boundDecision(environment, request)
      if (request.command && (hosted || (!answer && !prompt))) {
        // The command belongs to the approver, not to a container or an agent.
        return Effect.fail(new CI.ApprovalError(request.stepId, "unavailable",
          `${[request.title, request.summary].filter(Boolean).join(" ")}\n  Approve: ${request.command.join(" ")}` +
          (hosted ? "" : `\n  Or run it here: ${approvalEnvironmentNames(request)[0]}=true`)))
      }
      // Say which variable answered: an agent or a log reader sees why the gate passed.
      if (answer) return runApprovalCommand(request, answer.decision, environment).pipe(Effect.map(result => ({ ...result, via: answer.via })))
      const host = linked.get(request.requestId)
      if (host) {
        return Effect.tryPromise({
          try: async (signal) => {
            const done = new AbortController()
            signal.addEventListener("abort", () => done.abort(), { once: true })
            if (!prompt) console.log(`⏸ ${request.title} waits for your answer from a notification`)
            const tapped = host.answer(request.requestId, done.signal).then((result) => {
              console.log(`\n  ${result.decision === "approved" ? "Approved" : "Rejected"}${result.actor ? ` from ${result.actor}` : ""}.`)
              return result
            })
            const answers: Array<Promise<CI.ApprovalResult>> = [tapped]
            // A terminal that can't ask (closed stdin) leaves the links to answer.
            if (prompt) answers.push(ask(request, done.signal).then((decision) => ({ decision }), () => new Promise<never>(() => {})))
            try {
              return await Promise.race(answers)
            } finally {
              done.abort()
              host.forget(request.requestId)
              linked.delete(request.requestId)
            }
          },
          catch: (error) => new CI.ApprovalError(request.stepId, "unavailable",
            `${request.stepId} was not answered: ${error instanceof Error ? error.message : String(error)}`),
        })
      }
      if (prompt && !hosted) {
        return Effect.tryPromise({
          try: (signal) => ask(request, signal),
          catch: (error) => new CI.ApprovalError(request.stepId, "unavailable",
            `Could not ask for approval of ${request.stepId}: ${error instanceof Error ? error.message : String(error)}`),
        }).pipe(Effect.flatMap((decision) => runApprovalCommand(request, decision, environment)))
      }
      if (hosted) {
        const report: HostedApprovalRequest = {
          stepId: request.stepId, title: request.title, summary: request.summary, key: request.key,
          ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
          ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
          ...(slack ? { slack } : {}),
        }
        process.stderr.write(`${approvalRequestMarker}${JSON.stringify(report)}\n`)
        const reported = new CI.ApprovalError(request.stepId, "unavailable", `${request.stepId} waits for the host's approval: ${request.title}`)
        hostedApprovals.add(reported)
        return Effect.fail(reported)
      }
      return Effect.fail(new CI.ApprovalError(request.stepId, "unavailable", agentApprovalHint(request, rerun)))
    }),
  }
}

/** What an agent (or CI) without a terminal sees: the question, and how to answer it. */
/** A summary's lines, indented under the title; none without a summary. */
const summaryLines = (summary: string | undefined): string =>
  (summary ?? "").split(/\r?\n|\r/).filter(line => line.trim()).map(line => `  ${line}\n`).join("")

export const agentApprovalHint = (request: PromptableApproval & { readonly stepId: string }, rerun: string): string =>
  `${request.stepId} waits for approval: ${request.title}\n${summaryLines(request.summary)}` +
  `🤖 To approve, rerun with ${approvalEnvironmentNames(request)[0]}=approved ${rerun}, or EFFECT_CI_APPROVAL=approved for every step`

export const printApprovalRequest = (approval: PromptableApproval): void => {
  console.log(`\n⏸ Approval requested: ${approval.title}\n${summaryLines(approval.summary)}`.trimEnd() +
    (approval.command ? `\n  Approving runs: ${approval.command.join(" ")}` : ""))
}

/** An approved request with a command runs it here, attached to this terminal, without a
 * shell (a stage id from a registry can't inject one) and without the secrets the
 * workflow's steps get (EFFECT_CI_ENV). Everything else is the approver's own environment,
 * such as their npm login. Its exit is the decision. */
const runApprovalCommand = (
  request: CI.ApprovalRuntimeRequest,
  decision: CI.ApprovalDecision,
  environment: NodeJS.ProcessEnv,
): Effect.Effect<CI.ApprovalResult, CI.ApprovalError> => {
  const [file, ...args] = request.command ?? []
  if (!file || decision !== "approved") return Effect.succeed({ decision })
  const command = [file, ...args].join(" ")
  const env = { ...environment }
  for (const name of environment.EFFECT_CI_ENV?.split(",") ?? []) delete env[name.trim()]
  delete env.EFFECT_CI_ENV
  return Effect.callback<CI.ApprovalResult, CI.ApprovalError>((resume) => {
    const child = spawn(file, args, { stdio: "inherit", env })
    child.once("error", (error) => resume(Effect.fail(new CI.ApprovalError(request.stepId, "unavailable", `${command}: ${error.message}`))))
    child.once("close", (code) => resume(code === 0
      ? Effect.succeed({ decision })
      : Effect.fail(new CI.ApprovalError(request.stepId, "rejected", `${request.stepId} was not approved: ${command} exited ${code ?? 1}`))))
  })
}

/** Ask in the terminal. With `waiting`, anything but an explicit answer leaves a
 * hosted run waiting; without it (a local run, which cannot wait), it rejects. */
export function promptApproval(approval: PromptableApproval, options: { readonly waiting: true; readonly signal?: AbortSignal }): Promise<CI.ApprovalDecision | undefined>
export function promptApproval(approval: PromptableApproval, options?: { readonly signal?: AbortSignal }): Promise<CI.ApprovalDecision>
export async function promptApproval(
  approval: PromptableApproval,
  options: { readonly waiting?: boolean; readonly signal?: AbortSignal } = {},
): Promise<CI.ApprovalDecision | undefined> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    // Unix convention: the capital letter is what Enter picks. A pushed run can wait, so Enter leaves it for later.
    const choices = options.waiting ? "y/n, Enter to answer later" : "y/N"
    const labels = approval.approveLabel || approval.rejectLabel
      ? ` (y: ${approval.approveLabel ?? "approve"}, n: ${approval.rejectLabel ?? "reject"})`
      : ""
    // The request (its title and summary) is printed just above, by this run or by the host's
    // Git output, so the prompt doesn't repeat the title.
    const answer = (await rl.question(`Approve?${labels} [${choices}] `, options.signal ? { signal: options.signal } : {})).trim().toLowerCase()
    if (answer === "y" || answer === "yes") return "approved"
    if (answer === "n" || answer === "no" || !options.waiting) return "rejected"
    return undefined
  } finally {
    rl.close()
  }
}

/** Reads and drops what a person types for a moment. Their question was just answered elsewhere, and its prompt closed as
 * they typed: a yes meant for it must never reach the next question, which asks in the same words. */
export const dropTyped = async (signal: AbortSignal, ms = 2000): Promise<void> => {
  if (signal.aborted) return
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _encoding, done) => done() }), terminal: true })
  rl.on("SIGINT", () => { rl.close(); process.kill(process.pid, "SIGINT") })
  try { await delay(ms, undefined, { signal }).catch(() => {}) } finally { rl.close() }
}

/** A request the pushed run waits for, as the host's Git endpoint reports it. */
export interface PushApproval extends PromptableApproval {
  readonly requestId: string
  readonly stepId: string
  /** The host's approval route: POST {"decision":"approved"|"rejected"}. */
  readonly url: string
  readonly runUrl: string
  /** The run's page in Cloudflare's dashboard, where a person can answer too. */
  readonly detailsUrl?: string
  /** What `ci approve` answers it by. */
  readonly asked?: CIInternal.Asked
  /** The push ends and leaves the run waiting: nothing is asked here. */
  readonly left?: true
}

const optional = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined

/** The host's machine-readable approval line (`remote: effect-ci: ::effect-ci-push-approval::{…}`, prefix removed). */
export const pushApprovalOf = (line: string): PushApproval | undefined => {
  if (!line.startsWith(CIInternal.pushApprovalMarker)) return undefined
  let value: Record<string, unknown>
  try { value = JSON.parse(line.slice(CIInternal.pushApprovalMarker.length)) } catch { return undefined }
  const [requestId, stepId, title, url, runUrl] = [value.requestId, value.stepId, value.title, value.url, value.runUrl].map(optional)
  // The summary is optional: "" shows the title alone.
  const summary = optional(value.summary) ?? ""
  if (!requestId || !stepId || !title || !url || !runUrl) return undefined
  try { new URL(url); new URL(runUrl) } catch { return undefined }
  const [approveLabel, rejectLabel, detailsUrl] = [value.approveLabel, value.rejectLabel, value.detailsUrl].map(optional)
  return { requestId, stepId, title, summary, url, runUrl, ...(detailsUrl ? { detailsUrl } : {}), ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}),
    ...(value.asked ? { asked: value.asked as CIInternal.Asked } : {}), ...(value.left === true ? { left: true } : {}) }
}

/** The host's line that a request was answered, and by whom when it was a yes. */
export const pushAnsweredOf = (line: string): { readonly url: string; readonly said?: string } | undefined => {
  if (!line.startsWith(CIInternal.pushAnsweredMarker)) return undefined
  try {
    const value: Record<string, unknown> = JSON.parse(line.slice(CIInternal.pushAnsweredMarker.length))
    const url = optional(value.url), said = optional(value.said)
    return url ? { url, ...(said ? { said } : {}) } : undefined
  } catch { return undefined }
}

/** A pushed run's request and where to see and answer it, as the host's Git output shows them. */
export const pushApprovalText = (approval: PushApproval): string =>
  `⏸ Approval requested: ${approval.title}\n${summaryLines(approval.summary)}` +
  (approval.detailsUrl ? `  View on Cloudflare: ${approval.detailsUrl}\n` : `  Run: ${approval.runUrl}\n`)

/** The pushed run waits on the host, not on this process. An interactive terminal
 * may answer it with the push's own host sign-in; Enter leaves it waiting. Without a
 * terminal, or with JSON output, stderr says that a person decides and how to pass on their yes. */
export const answerPushApproval = async (approval: PushApproval, options: {
  readonly format: "text" | "json"
  readonly interactive: boolean
  /** The host connection's origin; a route elsewhere never gets its sign-in. */
  readonly origin: string
  readonly headers: () => Promise<HeadersInit>
  readonly signal: AbortSignal
  /** Other output came after the lines that introduced it: name it again, with its run. */
  readonly waited?: boolean
  /** Told as soon as the person typed an answer, before the host has it. */
  readonly typed?: () => void
  readonly prompt?: (approval: PushApproval, signal: AbortSignal) => Promise<CI.ApprovalDecision | undefined>
  readonly fetch?: typeof fetch
}): Promise<CI.ApprovalDecision | undefined> => {
  if (options.format !== "text" || !options.interactive) {
    // Text output shows Git's own lines already, with the request in them.
    process.stderr.write((options.format === "text" && !options.waited ? "" : pushApprovalText(approval)) +
      (approval.asked ? CIInternal.answerLines(approval.asked) : []).map(line => `  ${line}\n`).join(""))
    return undefined
  }
  const route = new URL(approval.url)
  if (route.origin !== options.origin) return undefined
  if (options.waited) process.stderr.write(pushApprovalText(approval))
  const ask = options.prompt ?? ((request, signal) => promptApproval(request, { waiting: true, signal }))
  const decision = await ask(approval, options.signal).catch(() => undefined)
  if (options.signal.aborted) return undefined
  if (!decision) { console.log("  Left waiting; answer it from the link above."); return undefined }
  options.typed?.()
  const { ok, late, status } = await sendDecision(route, decision, options)
  console.log(ok ? `  ${decision === "approved" ? "Approved" : "Rejected"}.`
    : late ? `  ${late}`
    : `  Could not record the decision (${status}); the run is still waiting. Answer it from the link above.`)
  return ok ? decision : undefined
}

/** Sends a person's answer to the host's approval route, with their own sign-in to the host. */
export const sendDecision = async (route: URL, decision: CI.ApprovalDecision, options: { readonly headers: () => Promise<HeadersInit>; readonly fetch?: typeof fetch }) => {
  const headers = new Headers(await options.headers())
  headers.set("content-type", "application/json")
  headers.set("origin", route.origin)
  const response = await (options.fetch ?? fetch)(route, { method: "POST", headers, body: JSON.stringify({ decision }),
    redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => undefined)
  // A late answer (409): the host says why, such as a run that already ended.
  const late = response?.status === 409 ? (await response.text().catch(() => "")).trim() : ""
  await response?.body?.cancel().catch(() => {})
  return { ok: response?.ok ?? false, late, status: response?.status ?? "no response" }
}

/** A local run's prompt: shown like `ci push` shows a hosted request. */
export const terminalApprovalPrompt: ApprovalPrompt = (approval, signal) => {
  printApprovalRequest(approval)
  return promptApproval(approval, { signal })
}
