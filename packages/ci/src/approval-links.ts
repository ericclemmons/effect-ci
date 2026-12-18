// Signed one-tap approval links. The host mints an approve and a reject link for
// each pending approval, bound to the run, the request id and the request's hash,
// and expiring. The host keeps the pending request and answers it once, so a used,
// changed or expired link is refused. A GET only shows the question (link previews
// and unfurlers fetch links); a POST answers it.
import type { ApprovalDecision, ApprovalResult, ApprovalRuntimeRequest } from "./index.ts"

/** The answer links a notifier shows for one pending approval. */
export interface ApprovalLinks {
  readonly approve: string
  readonly reject: string
}

export interface ApprovalLinkClaims {
  /** The run that waits, so a link from another run never answers this one. */
  readonly run: string
  readonly requestId: string
  /** The request's hash: a changed title, summary or label refuses the link. */
  readonly key: string
  readonly decision: ApprovalDecision
  /** Milliseconds since the epoch. */
  readonly expires: number
}

const encoder = new TextEncoder()

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

const fromBase64url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (character) => character.charCodeAt(0))

const signingKey = (secret: string) =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])

const sign = async (secret: string, claims: ApprovalLinkClaims): Promise<string> => {
  const payload = base64url(encoder.encode(JSON.stringify(claims)))
  const signature = await crypto.subtle.sign("HMAC", await signingKey(secret), encoder.encode(payload))
  return `${payload}.${base64url(new Uint8Array(signature))}`
}

/** Mints `{origin}/approvals/{token}` for each decision. */
export const mintApprovalLinks = async (
  secret: string,
  origin: string,
  claims: Omit<ApprovalLinkClaims, "decision">,
): Promise<ApprovalLinks> => {
  const base = origin.replace(/\/$/, "")
  const [approve, reject] = await Promise.all([
    sign(secret, { ...claims, decision: "approved" }),
    sign(secret, { ...claims, decision: "rejected" }),
  ])
  return { approve: `${base}/approvals/${approve}`, reject: `${base}/approvals/${reject}` }
}

export type ApprovalLinkCheck =
  | { readonly ok: true; readonly claims: ApprovalLinkClaims }
  | { readonly ok: false; readonly reason: "invalid" | "expired" }

/** Checks a token's signature first, then its expiry. */
export const readApprovalLink = async (secret: string, token: string, now = Date.now()): Promise<ApprovalLinkCheck> => {
  const [payload, signature, extra] = token.split(".")
  if (!payload || !signature || extra !== undefined) return { ok: false, reason: "invalid" }
  let claims: ApprovalLinkClaims
  try {
    const valid = await crypto.subtle.verify("HMAC", await signingKey(secret), fromBase64url(signature), encoder.encode(payload))
    if (!valid) return { ok: false, reason: "invalid" }
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(payload)))
  } catch {
    return { ok: false, reason: "invalid" }
  }
  return claims.expires > now ? { ok: true, claims } : { ok: false, reason: "expired" }
}

/** The approvals a host is waiting on. `settle` answers one at most once. */
export interface PendingApprovals {
  readonly get: (run: string, requestId: string) => Promise<PendingApproval | undefined> | PendingApproval | undefined
  readonly settle: (run: string, requestId: string, result: ApprovalResult) => Promise<boolean> | boolean
}

/** What the confirm page shows, and the hash a link must match. */
export type PendingApproval = Pick<ApprovalRuntimeRequest, "title" | "summary" | "key" | "workflowId" | "stepId" | "approveLabel" | "rejectLabel">

const escape = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)

const page = (status: number, title: string, body: string, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${escape(title)}</title>` +
    `<style>body{font:17px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}` +
    `button{font:inherit;padding:.6rem 1.4rem;border-radius:.5rem;border:0;color:#fff;background:#0b6e4f}` +
    `button.reject{background:#b3261e}p.run{color:#666;margin-top:-.5rem}p.summary{white-space:pre-line}</style>` +
    `<h1>${escape(title)}</h1>${body}`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      ...headers,
    },
  })

/**
 * Answers `GET` and `POST /approvals/{token}`. A GET shows the question with one
 * button; a POST answers it. `actor` names who answered, when the host knows.
 */
export const handleApprovalLink = async (request: Request, options: {
  readonly secret: string
  readonly pending: PendingApprovals
  readonly actor?: (request: Request) => string | undefined
  readonly now?: number
}): Promise<Response> => {
  // Anyone holding the link may answer: let a web app (such as ntfy's) POST it.
  const cors = { "access-control-allow-origin": "*" }
  const token = new URL(request.url).pathname.match(/\/approvals\/([^/]+)$/)?.[1]
  const check = token ? await readApprovalLink(options.secret, token, options.now) : { ok: false as const, reason: "invalid" as const }
  if (!check.ok) {
    return check.reason === "expired"
      ? page(410, "This approval link expired", "<p>Answer from a newer notification, or where the run asks.</p>", cors)
      : page(404, "This approval link is not valid", "", cors)
  }
  const { claims } = check
  const waiting = await options.pending.get(claims.run, claims.requestId)
  if (!waiting) {
    return page(410, "Already answered", "<p>This approval was already answered, or its run ended.</p>", cors)
  }
  if (waiting.key !== claims.key) {
    return page(409, "The request changed", "<p>This link was sent for an earlier version of this approval.</p>", cors)
  }
  const label = claims.decision === "approved" ? waiting.approveLabel ?? "Approve" : waiting.rejectLabel ?? "Reject"
  if (request.method === "GET" || request.method === "HEAD") {
    return page(200, waiting.title, `<p class="run">${escape(waiting.workflowId)} · ${escape(waiting.stepId)}</p>` +
      `<p class="summary">${escape(waiting.summary)}</p>` +
      `<form method="post"><button${claims.decision === "rejected" ? ` class="reject"` : ""}>${escape(label)}</button></form>`)
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST", ...cors } })
  }
  const actor = options.actor?.(request)
  if (!await options.pending.settle(claims.run, claims.requestId, { decision: claims.decision, ...(actor ? { actor } : {}) })) {
    return page(410, "Already answered", "<p>This approval was already answered, or its run ended.</p>", cors)
  }
  return page(200, `${claims.decision === "approved" ? "Approved" : "Rejected"}: ${waiting.title}`,
    `<p>${claims.decision === "approved" ? "The run continues." : "The run stops here."} You can close this page.</p>`, cors)
}
