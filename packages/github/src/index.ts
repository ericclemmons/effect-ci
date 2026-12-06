import { updateVisibleCheck } from "./check-update.ts"
import { createReportedCheck } from "./check-create.ts"

export type CheckConclusion =
  | "action_required"
  | "cancelled"
  | "failure"
  | "neutral"
  | "skipped"
  | "success"
  | "timed_out"

export interface CreateCheckOptions {
  readonly token: string
  readonly repository: string
  readonly sha: string
  readonly name: string
  readonly title: string
  readonly summary: string
  readonly text?: string
  readonly status?: "queued" | "in_progress"
  readonly conclusion?: CheckConclusion
  readonly detailsUrl?: string
  readonly externalId?: string
  /** Trusted App identity from the installation-token issuer; enables scoped recovery. */
  readonly appSlug?: string
}

export interface CheckRun {
  readonly id: number
  readonly htmlUrl: string
}

export interface UpdateCheckOptions {
  readonly token: string
  readonly repository: string
  readonly checkId: number
  readonly detailsUrl?: string
  readonly name?: string
  readonly title: string
  readonly summary: string
  readonly text?: string
  readonly status?: "queued" | "in_progress" | "completed"
  readonly conclusion?: CheckConclusion
}

const headers = (token: string) => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  "user-agent": "effect-ci-testbed",
  "x-github-api-version": "2026-03-10",
})

const responseError = async (operation: string, response: Response) => {
  const body = await response.text()
  return new Error(`GitHub ${operation} failed (${response.status}): ${body}`)
}

export const createCheck = async (
  options: CreateCheckOptions,
): Promise<CheckRun> => {
  options = { ...options }
  const url = `https://api.github.com/repos/${options.repository}/check-runs`
  const requestHeaders = headers(options.token)
  const body = JSON.stringify({
    name: options.name,
    head_sha: options.sha,
    status: options.conclusion ? "completed" : (options.status ?? "in_progress"),
    ...(options.conclusion ? { conclusion: options.conclusion } : {}),
    ...(options.detailsUrl ? { details_url: options.detailsUrl } : {}),
    ...(options.externalId ? { external_id: options.externalId } : {}),
    output: {
      title: options.title,
      summary: options.summary,
      ...(options.text ? { text: options.text } : {}),
    },
  })
  const response = await createReportedCheck(options, body, requestHeaders,
    () => fetch(url, { method: "POST", headers: requestHeaders, body, redirect: "manual" }),
  )
  if (!(response instanceof Response)) return response

  if (!response.ok) {
    throw await responseError("create check", response)
  }

  const check = await response.json() as { id: number; html_url: string }
  return { id: check.id, htmlUrl: check.html_url }
}

export const updateCheck = async (
  options: UpdateCheckOptions,
): Promise<CheckRun> => {
  // Pin the target and serialized body before the first attempt. A retry must
  // not observe later mutations through a caller's options object.
  const checkId = options.checkId
  const url = `https://api.github.com/repos/${options.repository}/check-runs/${checkId}`
  const request: RequestInit = {
    method: "PATCH",
    headers: headers(options.token),
    body: JSON.stringify({
      ...(options.name ? { name: options.name } : {}),
      ...(options.detailsUrl ? { details_url: options.detailsUrl } : {}),
      status: options.conclusion ? "completed" : (options.status ?? "in_progress"),
      ...(options.conclusion ? { conclusion: options.conclusion } : {}),
      output: {
        title: options.title,
        summary: options.summary,
        ...(options.text ? { text: options.text } : {}),
      },
    }),
  }
  const response = await updateVisibleCheck(() => fetch(url, request))

  if (!response.ok) {
    throw await responseError(`update check ${checkId}`, response)
  }

  const check = await response.json() as { id: number; html_url: string }
  return { id: check.id, htmlUrl: check.html_url }
}

export * from "./app.ts"
export * from "./checkout-auth.ts"
export * from "./check-cache.ts"
export * from "@effect-ci-testbed/ci/input-evidence"
export * from "./reporter.ts"
export * from "./repair.ts"
