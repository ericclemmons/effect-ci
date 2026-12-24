// A local run's approval links: `ci run` serves them while a request waits, so a
// notification (Slack, Google Chat) can answer with one tap.
import type * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { randomBytes, randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"

export interface LocalApprovalLinks {
  readonly mint: (request: CI.ApprovalRuntimeRequest) => Promise<CIInternal.ApprovalLinks>
  /** Resolves when a link answers the request; rejects when its links expire. */
  readonly answer: (requestId: string, signal: AbortSignal) => Promise<CI.ApprovalResult>
  /** Stops answering a request (the terminal answered it, or the run ended). */
  readonly forget: (requestId: string) => void
  readonly close: () => void
}

const day = 24 * 60 * 60 * 1000

const toRequest = async (message: IncomingMessage, origin: string): Promise<Request> => {
  const chunks: Array<Buffer> = []
  for await (const chunk of message) chunks.push(chunk as Buffer)
  const headers = new Headers()
  for (const [name, value] of Object.entries(message.headers)) {
    if (typeof value === "string") headers.set(name, value)
  }
  const method = message.method ?? "GET"
  return new Request(new URL(message.url ?? "/", origin), {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
  })
}

/**
 * Serves `/approvals/{token}` on 127.0.0.1. Links use `EFFECT_CI_APPROVAL_URL`
 * when set (a tunnel to `EFFECT_CI_APPROVAL_PORT`, 8790 by default), so another
 * device can reach them; otherwise the local address. Each run signs with its own key.
 */
export const startApprovalLinks = async (environment: NodeJS.ProcessEnv): Promise<LocalApprovalLinks> => {
  const secret = randomBytes(32).toString("hex")
  const run = randomUUID()
  // Internal: tests shorten the lifetime to show an expired link.
  const lifetime = Number(environment.EFFECT_CI_APPROVAL_LINK_TTL_MS) || day
  const waiting = new Map<string, {
    readonly request: CI.ApprovalRuntimeRequest
    readonly answered: Promise<CI.ApprovalResult>
    readonly resolve: (result: CI.ApprovalResult) => void
    readonly expires: number
  }>()
  // The answer resumes the run only once its response is sent: the run may end right after.
  const pendingFor = (answered: Array<() => void>): CIInternal.PendingApprovals => ({
    get: (runId, requestId) => runId === run ? waiting.get(requestId)?.request : undefined,
    settle: (runId, requestId, result) => {
      const entry = runId === run ? waiting.get(requestId) : undefined
      if (!entry) return false
      waiting.delete(requestId)
      answered.push(() => entry.resolve(result))
      return true
    },
  })
  const publicUrl = environment.EFFECT_CI_APPROVAL_URL
  const port = Number(environment.EFFECT_CI_APPROVAL_PORT) || (publicUrl ? 8790 : 0)
  let origin = ""
  const server: Server = createServer((message, response) => {
    const answered: Array<() => void> = []
    const resume = () => { for (const resolve of answered.splice(0)) resolve() }
    // Even when the tapper hangs up, the answer stands.
    response.once("close", resume)
    void toRequest(message, origin)
      .then((request) => CIInternal.handleApprovalLink(request, {
        secret,
        pending: pendingFor(answered),
        // Unverified: the notifier adds `?via=slack` so the run says where the answer came from.
        actor: (request) => new URL(request.url).searchParams.get("via")?.slice(0, 64) || undefined,
      }))
      .then(async (answer) => {
        response.writeHead(answer.status, Object.fromEntries(answer.headers))
        response.end(Buffer.from(await answer.arrayBuffer()), resume)
      }, () => {
        response.writeHead(500)
        response.end()
      })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => resolve())
  })
  server.unref()
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  origin = publicUrl ? new URL(publicUrl).origin : local

  return {
    mint: (request) => {
      const expires = Date.now() + lifetime
      let resolve!: (result: CI.ApprovalResult) => void
      const answered = new Promise<CI.ApprovalResult>((done) => { resolve = done })
      waiting.set(request.requestId, { request, answered, resolve, expires })
      return CIInternal.mintApprovalLinks(secret, origin, { run, requestId: request.requestId, key: request.key, expires })
    },
    answer: (requestId, signal) => {
      const entry = waiting.get(requestId)
      if (!entry) return Promise.reject(new Error(`No approval links for ${requestId}`))
      return new Promise((resolve, reject) => {
        const expired = setTimeout(() => {
          waiting.delete(requestId)
          reject(new Error("its approval links expired"))
        }, entry.expires - Date.now())
        signal.addEventListener("abort", () => clearTimeout(expired), { once: true })
        void entry.answered.then((result) => {
          clearTimeout(expired)
          resolve(result)
        })
      })
    },
    forget: (requestId) => { waiting.delete(requestId) },
    close: () => { server.close() },
  }
}
