// `ci connect github`: the host's own GitHub App, kept in the Worker secret EFFECT_CI_GITHUB_APP (src/github-mirror.ts).
// Only this file writes it, with the Cloudflare login `ci setup` uses. Cloudflare keeps a secret a deploy leaves out, and the
// host uses it as soon as it is written: nothing is deployed.
import { cloudflareLogin } from "./cloudflare-login.ts"
import { hostOrigin, refuseElsewhere, type HostProject } from "./host-project.ts"

export const githubAppSecret = "EFFECT_CI_GITHUB_APP"

export interface ConnectedHost {
  /** Where GitHub sends the host's webhooks, and where its pages are. */
  readonly origin: string
  /** It has an App already. */
  readonly connected: boolean
  /** Stores the App GitHub made: `{ id, slug, privateKey, webhookSecret }`. */
  readonly write: (app: { readonly id: number; readonly slug: string; readonly privateKey: string; readonly webhookSecret: string }) => Promise<void>
}

export const connectedHost = async (host: string, project?: HostProject): Promise<ConnectedHost> => {
  const login = await cloudflareLogin(), { token, accountId } = login
  const here = await hostOrigin(login, host)
  if (project?.origin && !project.asked) refuseElsewhere(login, project, here, "setup")
  const api = async <T>(path: string, init: RequestInit = {}): Promise<T | undefined> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${host}${path}`,
      { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } })
    if (response.status === 404) return undefined
    if (!response.ok) throw Error(`Could not ${init.method === "PUT" ? "store the GitHub App on" : "read"} ${host}: Cloudflare API failed with HTTP ${response.status}`)
    return (await response.json() as { result?: T }).result
  }
  const bindings = (await api<{ bindings?: ReadonlyArray<{ name: string; text?: string }> }>("/settings"))?.bindings ?? []
  // Never write to a Worker that isn't this host.
  if (bindings.find(binding => binding.name === "EFFECT_CI_HOST_NAME")?.text !== host) throw Error(`There is no Effect CI host ${host}. Set it up first: ci setup`)
  const origin = project?.origin ?? here
  if (!origin) throw Error(`${host} has no workers.dev address, so GitHub has nowhere to send pushes. Nothing was changed.`)
  const secrets = (await api<ReadonlyArray<{ name: string }>>("/secrets")) ?? []
  return {
    origin, connected: secrets.some(({ name }) => name === githubAppSecret),
    write: async app => { await api("/secrets", { method: "PUT", body: JSON.stringify({ name: githubAppSecret, type: "secret_text", text: JSON.stringify(app) }) }) },
  }
}
