import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"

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
