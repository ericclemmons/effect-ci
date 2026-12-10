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

/** Decisions come from the environment. Without one, a hosted run (the host sets
 * EFFECT_CI_HOSTED_APPROVALS=1) reports the request and stops; the host waits for
 * the decision without a container and runs again with EFFECT_CI_APPROVAL_<STEP>. */
export const environmentApprovalHandler = (environment: NodeJS.ProcessEnv = process.env): CI.ApprovalHandler => ({
  request: (request) => Effect.suspend(() => {
    const decision = environmentDecision(environment, request.stepId)
    if (decision) return Effect.succeed({ decision })
    if (environment.EFFECT_CI_HOSTED_APPROVALS === "1") {
      const hosted: HostedApprovalRequest = {
        stepId: request.stepId, title: request.title, summary: request.summary,
        ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
        ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
      }
      process.stderr.write(`${approvalRequestMarker}${JSON.stringify(hosted)}\n`)
    }
    return Effect.fail(new CI.ApprovalError(request.stepId, "unavailable",
      `No approval handler is available for ${request.stepId} (set ${approvalEnvironmentName(request.stepId)}=true to approve it)`))
  }),
})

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

/** Ask in the terminal. Anything but an explicit answer leaves the run waiting. */
export const promptApproval = async (approval: PendingApproval): Promise<CI.ApprovalDecision | undefined> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const approve = approval.approveLabel ?? "approve"
    const reject = approval.rejectLabel ?? "reject"
    const answer = (await rl.question(`${approval.title} [${approve}=y / ${reject}=n / leave waiting=Enter] `)).trim().toLowerCase()
    return answer === "y" || answer === "yes" ? "approved" : answer === "n" || answer === "no" ? "rejected" : undefined
  } finally {
    rl.close()
  }
}
