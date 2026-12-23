// `ci secrets`. Each secret is one Worker secret on the host (src/stored-secrets.ts) that only this file writes: the value and
// the hosts it may go to, together, so one is never there without the other. Cloudflare keeps a secret a deploy leaves out,
// and new runs use one as soon as it is written: nothing is deployed.
import { askHost } from "./budget.ts"
import { cloudflareLogin } from "./cloudflare-login.ts"
import { hostOrigin, refuseElsewhere, type HostProject } from "./host-project.ts"
import { landedOnly } from "./src/secret-grants.ts"
import { isHostName, reservedHosts, secretForm, secretPrefix, type StoredSecret } from "./src/stored-secrets.ts"

/** Never a value: nothing outside the host can read one back. */
export interface HostSecret {
  readonly name: string
  /** Undefined: the host didn't say. Empty: something `ci secrets` didn't write, which no step gets. */
  readonly hosts?: ReadonlyArray<string>
}

const nothing = "Nothing was changed."

/** Throws, before anything is read or written, for a name or hosts a secret can't have. It never repeats a host it refuses:
 * someone may have pasted the secret there. */
export const checkSecret = (name: string, hosts: ReadonlyArray<string>): ReadonlyArray<string> => {
  checkName(name)
  if (!hosts.length) throw Error(`Say where ${name} may go. ${nothing}\n  ci secrets set ${name} --host api.example.com`)
  const listed = [...new Set(hosts.map(host => host.trim().toLowerCase()))]
  if (listed.some(host => reservedHosts.has(host)))
    throw Error(`A step gets the token for Cloudflare's API from the host itself, for its deploys: yield* CI.env("CLOUDFLARE_API_TOKEN"). ${nothing}`)
  if (!listed.every(isHostName)) throw Error(`--host takes only a host name, without https:// or a path. ${nothing}\n  ci secrets set ${name} --host api.example.com`)
  return listed
}
const checkName = (name: string) => {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw Error(`A secret's name has only capital letters, digits and _, such as API_TOKEN. ${nothing}`)
  if (name === "CLOUDFLARE_API_TOKEN" || landedOnly(name) || /^(EFFECT_CI|GITHUB_(?!TOKEN$))/.test(name)) throw Error(`${name} is a name the host uses itself. Pick another. ${nothing}`)
}

/** Throws for a value the host can't put in a request, without showing any of it. */
export const checkValue = (name: string, hosts: ReadonlyArray<string>, value: string): void => {
  if (!value) throw Error(`No value came in. ${nothing} Type it when asked, or:\n  ci secrets set ${name} ${hostFlags(hosts)} < token.txt`)
  if (/^https?:\/\//i.test(value)) throw Error(`That is a whole address, and only its secret part is the secret. ${nothing}\n` +
    `Write the address in your code with $${name} where the secret part was, then set only that part:\n  ci secrets set ${name} ${hostFlags(hosts)}`)
  if (!/^[\x20-\x7e]+$/.test(value)) throw Error(`The value has a line break or another character that can't be in a header or an address, as a key file has. ${nothing}`)
  if (value.length < 4) throw Error(`The value is too short to keep out of a step's output: use 4 characters or more. ${nothing}`)
}
const hostFlags = (hosts: ReadonlyArray<string>) => hosts.map(host => `--host ${host}`).join(" ")

const open = async (host: string, project: HostProject | undefined, writes: boolean) => {
  const login = await cloudflareLogin(), { token, accountId } = login
  if (project?.origin && !project.asked) refuseElsewhere(login, project, await hostOrigin(login, host), "setup")
  const api = async <T>(path: string, init: RequestInit = {}): Promise<T | undefined> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${host}${path}`,
      { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } })
    if (response.status === 404) return undefined
    if (!response.ok) throw Error(`${writes ? "The secret wasn't changed" : `Could not read ${host}'s secrets`}: Cloudflare API failed with HTTP ${response.status}`)
    return (await response.json() as { result?: T }).result
  }
  const bindings = (await api<{ bindings?: ReadonlyArray<{ name: string; text?: string }> }>("/settings"))?.bindings ?? []
  const plain = (name: string) => bindings.find(binding => binding.name === name)?.text
  // Never write to a Worker that isn't this host.
  if (plain("EFFECT_CI_HOST_NAME") !== host) throw Error(`There is no Effect CI host ${host}. Set it up first: ci setup`)
  // It would hand its steps the whole text.
  if (plain("EFFECT_CI_SECRETS") !== secretForm) throw Error(`Host ${host} is older than ci secrets. ${nothing} Update it first:\n  ci setup --name ${host}`)
  const names = async () => ((await api<ReadonlyArray<{ name: string }>>("/secrets")) ?? [])
    .flatMap(({ name }) => name.startsWith(secretPrefix) && !landedOnly(name.slice(secretPrefix.length)) ? [name.slice(secretPrefix.length)] : []).sort()
  return { api, names }
}

/** Every secret's name and hosts, never a value. */
export const listSecrets = async (host: string, project?: HostProject): Promise<ReadonlyArray<HostSecret>> => {
  const { names } = await open(host, project, false)
  const [stored, said] = await Promise.all([names(), askHost<ReadonlyArray<HostSecret>>(host, "/secrets")])
  return stored.map(name => Array.isArray(said) ? { name, hosts: said.find(secret => secret.name === name)?.hosts ?? [] } : { name })
}

/** Stores a secret, or replaces it: its value and its hosts. Says whether it was there. */
export const setSecret = async (host: string, name: string, secret: StoredSecret, project?: HostProject): Promise<{ readonly replaced: boolean }> => {
  const { api, names } = await open(host, project, true)
  const replaced = (await names()).includes(name)
  await api("/secrets", { method: "PUT", body: JSON.stringify({ name: secretPrefix + name, type: "secret_text", text: JSON.stringify({ value: secret.value, hosts: secret.hosts }) }) })
  return { replaced }
}

export const removeSecret = async (host: string, name: string, project?: HostProject): Promise<void> => {
  checkName(name)
  const { api, names } = await open(host, project, true)
  if (!(await names()).includes(name)) throw Error(`${name} isn't set on ${host}. ${nothing} What is: ci secrets`)
  await api(`/secrets/${secretPrefix}${name}`, { method: "DELETE" })
}
