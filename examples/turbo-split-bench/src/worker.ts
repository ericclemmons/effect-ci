import { DurableObject } from "cloudflare:workers"
import * as Cloudflare from "@effect-ci/cloudflare"
import { benchWorkflow, type Mode } from "../.cloudflare/ci/workflow.ts"

export { WorkspaceContainer } from "@effect-ci/cloudflare"

interface BenchParameters extends Cloudflare.WorkflowParameters {
  readonly mode: Mode
  readonly packages: number
  readonly modules: number
  readonly cacheUrl?: string
  readonly team?: string
}

const bench = async (parameters: Cloudflare.WorkflowParameters) => {
  const { mode, packages, modules, cacheUrl, team } = parameters as BenchParameters
  return benchWorkflow({ mode, packages, modules, ...(cacheUrl && team ? { cacheUrl, team } : {}) })
}
/** Same image, instance size and empty caches for every mode; only the graph's
 * orchestration differs. Every action that forks a revision gets its own Container. */
const options = {
  cache: false,
  root: "examples/turbo-split-bench",
  container: {
    image: "cloudflare/debian-trixie",
    instance: "standard-4",
    setupCommand: "set -eu; command -v git >/dev/null || { apt-get update -qq && " +
      "DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends bash ca-certificates git >/dev/null; }; mkdir -p /workspace",
  },
} as const

/** `reuseWorkspace: false`, as examples/turbo-distributed: a snapshot after every action. */
export const BenchWorkflow = Cloudflare.workflowEntrypoint(bench, { ...options, reuseWorkspace: false })

/** The runner's default (`workspaceSnapshots: "when-needed"`): serial actions share one
 * live workspace; parallel consumers fork from a snapshot taken once; no snapshot after a task. */
export const BenchWorkflowLive = Cloudflare.workflowEntrypoint(bench, options)

/** A minimal Turbo remote cache (the v8 artifacts API), one Durable Object per
 * team. A run uses a fresh team, so every run starts with an empty cache. */
export class TurboCache extends DurableObject {
  override async fetch(request: Request): Promise<Response> {
    const hash = new URL(request.url).pathname.split("/").pop()!
    if (request.method === "PUT") {
      await this.ctx.storage.put(hash, await request.arrayBuffer())
      const duration = request.headers.get("x-artifact-duration")
      if (duration) await this.ctx.storage.put(`${hash}:duration`, duration)
      return Response.json({ urls: [] })
    }
    const body = await this.ctx.storage.get<ArrayBuffer>(hash)
    if (!body) return new Response("Not found", { status: 404 })
    const headers = new Headers({ "content-type": "application/octet-stream" })
    const duration = await this.ctx.storage.get<string>(`${hash}:duration`)
    if (duration) headers.set("x-artifact-duration", duration)
    return new Response(request.method === "HEAD" ? null : body, { headers })
  }
}

interface Environment {
  readonly TurboCache: DurableObjectNamespace<TurboCache>
}

export default {
  async fetch(request: Request, environment: Environment): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/v8/artifacts/status") return Response.json({ status: "enabled" })
    if (url.pathname === "/v8/artifacts/events") return new Response(null, { status: 200 })
    const match = /^\/v8\/artifacts\/([a-f0-9]{8,64})$/.exec(url.pathname)
    const team = url.searchParams.get("slug") ?? url.searchParams.get("teamId")
    if (match && team && /^[a-z0-9-]{1,64}$/.test(team) && ["GET", "HEAD", "PUT"].includes(request.method))
      return environment.TurboCache.getByName(team).fetch(request)
    return new Response("Turbo split benchmark", { status: url.pathname === "/" ? 200 : 404 })
  },
}
