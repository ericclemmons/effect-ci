import { verifyAccess } from "./access-token.ts"

export interface OperatorEnvironment {
  EFFECT_CI_ACCESS_ISSUER?: string
  EFFECT_CI_ACCESS_AUD?: string
  EFFECT_CI_API_TOKEN?: string
}
export type RemoteForward = (request: Request, environment: OperatorEnvironment) => Promise<Response>

const allowedRoute = (request: Request, pathname: string) =>
  request.method === "POST" && pathname === "/runs" || request.method === "GET" &&
  (pathname === "/capabilities" || /^\/runs\/[A-Za-z0-9_-]+(?:\/events)?$/.test(pathname))

/** Access is the operator identity. The internal bearer only adapts the legacy
 * worker gate and never leaves this request or reaches a project workspace. */
export const operatorRemote = async (request: Request, environment: OperatorEnvironment, forward: RemoteForward,
  verify = async (req: Request) => {
    if (environment.EFFECT_CI_ACCESS_ISSUER && environment.EFFECT_CI_ACCESS_AUD) {
      try { await verifyAccess(req.headers.get("cf-access-jwt-assertion") ?? "", environment.EFFECT_CI_ACCESS_ISSUER, environment.EFFECT_CI_ACCESS_AUD); return true } catch { return false }
    }
    return false
  }): Promise<Response> => {
  const url = new URL(request.url)
  // Approving, and running again what an update closed, is operator authority only.
  const approval = request.method === "POST" && /^\/runs\/[A-Za-z0-9_-]+\/(?:approvals\/[^/]{1,256}|again)$/.test(url.pathname)
  if (!allowedRoute(request, url.pathname) && !approval) return forward(request, environment)
  if (request.headers.has("authorization")) return forward(request, environment)
  const origin = request.headers.get("origin"), site = request.headers.get("sec-fetch-site")
  if (origin !== null && origin !== url.origin || site !== null && !["none", "same-origin"].includes(site) ||
      request.method === "POST" && request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" ||
      !await verify(request)) return new Response("Unauthorized", { status: 401 })
  const token = crypto.randomUUID()
  const headers = new Headers(request.headers)
  headers.set("authorization", `Bearer ${token}`)
  return forward(new Request(request, { headers }), { ...environment, EFFECT_CI_API_TOKEN: token })
}
