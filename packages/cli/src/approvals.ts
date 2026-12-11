import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import { createInterface } from "node:readline/promises"

export const approvalEnvironmentName = CIInternal.approvalEnvironmentName

const decisionOf = (value: string | undefined): CI.ApprovalDecision | undefined => {
  const normalized = value?.trim().toLowerCase()
  if (normalized === "true" || normalized === "approved") return "approved"
  if (normalized === "false" || normalized === "rejected") return "rejected"
  return undefined
}

/** A step's own decision wins; `EFFECT_CI_APPROVAL` answers every request. */
export const environmentDecision = (environment: NodeJS.ProcessEnv, stepId: string): CI.ApprovalDecision | undefined =>
  decisionOf(environment[approvalEnvironmentName(stepId)]) ?? decisionOf(environment.EFFECT_CI_APPROVAL)

export const approvalRequestMarker = CIInternal.approvalRequestMarker

export interface HostedApprovalRequest {
  readonly stepId: string
  readonly title: string
  readonly summary: string
  readonly approveLabel?: string
  readonly rejectLabel?: string
}

/** What a terminal prompt needs to ask; both hosted and local requests have it. */
export interface PromptableApproval {
  readonly title: string
  readonly summary: string
  readonly approveLabel?: string
  readonly rejectLabel?: string
}

export type ApprovalPrompt = (approval: PromptableApproval, signal: AbortSignal) => Promise<CI.ApprovalDecision>

/** Decisions come from the environment. Without one, an interactive local run asks
 * through `prompt`, one request at a time so parallel steps do not interleave. A
 * hosted run (the host sets EFFECT_CI_HOSTED_APPROVALS=1) reports the request and
 * stops; the host waits for the decision without a container and runs again with
 * EFFECT_CI_APPROVAL_<STEP>. */
export const environmentApprovalHandler = (
  environment: NodeJS.ProcessEnv = process.env,
  prompt?: ApprovalPrompt,
): CI.ApprovalHandler => {
  let queue: Promise<unknown> = Promise.resolve()
  return {
    request: (request) => Effect.suspend(() => {
      const decision = environmentDecision(environment, request.stepId)
      if (decision) return Effect.succeed({ decision })
      const hosted = environment.EFFECT_CI_HOSTED_APPROVALS === "1"
      if (prompt && !hosted) {
        return Effect.tryPromise({
          try: (signal) => {
            // Yield a turn first: a rejection that ends the run interrupts the waiting steps before they ask.
            const answer = queue.then(() => new Promise((resolve) => setImmediate(resolve)))
              .then(() => signal.aborted ? "rejected" as const : prompt(request, signal))
            queue = answer.catch(() => undefined)
            return answer
          },
          catch: (error) => new CI.ApprovalError(request.stepId, "unavailable",
            `Could not ask for approval of ${request.stepId}: ${error instanceof Error ? error.message : String(error)}`),
        }).pipe(Effect.map((decision) => ({ decision })))
      }
      if (hosted) {
        const report: HostedApprovalRequest = {
          stepId: request.stepId, title: request.title, summary: request.summary,
          ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
          ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
        }
        process.stderr.write(`${approvalRequestMarker}${JSON.stringify(report)}\n`)
      }
      return Effect.fail(new CI.ApprovalError(request.stepId, "unavailable",
        `No approval handler is available for ${request.stepId} (set ${approvalEnvironmentName(request.stepId)}=true to approve it)`))
    }),
  }
}

/** A pending request the host published on the run's event stream. */
export interface PendingApproval {
  readonly requestId: string
  readonly stepId: string
  readonly title: string
  readonly summary: string
  readonly approveLabel?: string
  readonly rejectLabel?: string
  readonly path: string
  readonly detailsUrl?: string
}

export const pendingApprovalOf = (event: { readonly type: string; readonly stepName?: string; readonly output?: unknown }): PendingApproval | undefined => {
  if (event.type !== "step_completed" || !event.stepName?.startsWith("approval:request:")) return undefined
  let value = event.output
  if (typeof value === "string") {
    try { value = JSON.parse(value) } catch { return undefined }
  }
  const approval = (value as { approval?: Record<string, unknown> } | undefined)?.approval
  if (!approval || typeof approval.requestId !== "string" || typeof approval.title !== "string" ||
      typeof approval.summary !== "string" || typeof approval.path !== "string" ||
      !/^runs\/[A-Za-z0-9_-]+\/approvals\/[^/]+$/.test(approval.path)) return undefined
  return approval as unknown as PendingApproval
}

export const printApprovalRequest = (approval: PromptableApproval): void => {
  console.log(`\n⏸ Approval requested: ${approval.title}\n  ${approval.summary}`)
}

/** Ask in the terminal. With `waiting`, anything but an explicit answer leaves a
 * hosted run waiting; without it (a local run, which cannot wait), it rejects. */
export function promptApproval(approval: PromptableApproval, options: { readonly waiting: true }): Promise<CI.ApprovalDecision | undefined>
export function promptApproval(approval: PromptableApproval, options?: { readonly signal?: AbortSignal }): Promise<CI.ApprovalDecision>
export async function promptApproval(
  approval: PromptableApproval,
  options: { readonly waiting?: boolean; readonly signal?: AbortSignal } = {},
): Promise<CI.ApprovalDecision | undefined> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const approve = approval.approveLabel ?? "approve"
    const reject = approval.rejectLabel ?? "reject"
    const choices = options.waiting ? `${approve}=y / ${reject}=n / leave waiting=Enter` : `${approve}=y / ${reject}=n or Enter`
    const answer = (await rl.question(`${approval.title} [${choices}] `, options.signal ? { signal: options.signal } : {})).trim().toLowerCase()
    if (answer === "y" || answer === "yes") return "approved"
    if (answer === "n" || answer === "no" || !options.waiting) return "rejected"
    return undefined
  } finally {
    rl.close()
  }
}

/** A local run's prompt: shown like `effect-ci push` shows a hosted request. */
export const terminalApprovalPrompt: ApprovalPrompt = (approval, signal) => {
  printApprovalRequest(approval)
  return promptApproval(approval, { signal })
}
