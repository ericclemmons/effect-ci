/** Whose signature counts, by the name people see: an SSH ed25519 public key, as its `.pub` file has it. */
export type TrustedKeys = Readonly<Record<string, string>>

const publicKey = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/
/** A key without its comment. */
export const keyOf = (line: string): string => line.trim().split(/\s+/).slice(0, 2).join(" ")
/** `people`, or an error that names the one whose key isn't one. */
export const trustedKeys = (people: TrustedKeys): TrustedKeys => {
  for (const [name, key] of Object.entries(people)) {
    if (!publicKey.test(keyOf(key))) throw new Error(`CI.trusted: the key of ${name} isn't an SSH ed25519 public key, such as ~/.ssh/id_ed25519.pub holds`)
  }
  return Object.fromEntries(Object.entries(people).map(([name, key]) => [name, keyOf(key)]))
}

/** What a plan says of a step, as far as trust goes. */
interface Planned {
  readonly id: string
  readonly trusted?: TrustedKeys
  readonly always?: boolean
  readonly condition?: unknown
  readonly rollbackFor?: string
  readonly secrets?: ReadonlyArray<string>
  readonly approvals?: ReadonlyArray<unknown>
  readonly artifacts?: ReadonlyArray<unknown>
  readonly dependencies?: ReadonlyArray<string>
}
/** Why a pass of step `id` counts only where it ran: it, or a step it uses, does more than check. Undefined when nothing in the plan says so. */
export const untrustable = (nodes: ReadonlyArray<Planned>, id: string): string | undefined => {
  const byId = new Map(nodes.map((node) => [node.id, node])), used = new Set([id])
  for (const each of used) for (const other of byId.get(each)?.dependencies ?? []) used.add(other)
  const user = nodes.find((node) => node.id !== id && node.dependencies?.includes(id))
  if (user) return `${user.id} uses it, and may need the files it writes`
  for (const each of used) {
    const node = byId.get(each), it = each === id ? "it" : each
    if (node?.secrets?.length) return `${it} is given ${node.secrets.join(", ")}`
    if (node?.approvals?.length) return `${it} asks for an approval`
    if (node?.always) return `${it} runs every time (CI.always)`
    if (node?.condition) return `${it} runs only sometimes (CI.when)`
    if (node?.artifacts?.length) return `${it} keeps or takes an artifact`
    if (nodes.some(({ rollbackFor }) => rollbackFor === each)) return `${it} has a rollback, so it changes something`
  }
  return undefined
}

/** What `ssh-keygen -Y sign` is given as the namespace: a signature made for anything else never counts here. */
export const signatureNamespace = "effect-ci"

/** What a signature is of. */
export interface SignedPasses {
  readonly version: 1
  /** The project's name on its host. */
  readonly repository: string
  /** The Git tree of the files the checks ran on. */
  readonly tree: string
  /** Where they ran, such as `darwin-arm64`. */
  readonly machine: string
  /** The steps that passed, by id. */
  readonly checks: ReadonlyArray<string>
}
/** The signed text, and the armored signature `ssh-keygen` made of it. */
export interface SignedStatement { readonly statement: string; readonly signature: string }

export const statementOf = (passes: SignedPasses): string => JSON.stringify(passes)
/** Undefined for anything `statementOf` doesn't make. */
export const passesOf = (statement: string): SignedPasses | undefined => {
  let value: Partial<SignedPasses> | null
  try { value = JSON.parse(statement) as Partial<SignedPasses> | null } catch { return undefined }
  return value?.version === 1 && typeof value.repository === "string" && /^[a-f0-9]{40}$/.test(String(value.tree)) && /^[\w-]{1,40}$/.test(String(value.machine))
    && Array.isArray(value.checks) && value.checks.every((check) => typeof check === "string") ? value as SignedPasses : undefined
}
