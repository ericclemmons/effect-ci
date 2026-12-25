import * as Context from "effect/Context"
import * as Layer from "effect/Layer"

/** Whose signature counts, by the name people see: an SSH ed25519 public key, as its `.pub` file has it. */
export type TrustedKeys = Readonly<Record<string, string>>

/** Whether a local pass of a step is signed (`CI.signed`). */
export const Signed = Context.Reference<boolean>("@effect-ci/Signed", { defaultValue: () => false })
/** Whose signed passes of a step a host takes (`CI.trust`). */
export const Trusted = Context.Reference<TrustedKeys | undefined>("@effect-ci/Trusted", { defaultValue: () => undefined })

/** Provided to a workflow, a group of steps or one step. */
export type StepSetting = Layer.Layer<never>
const settings = new WeakSet<object>()
const setting = (layer: StepSetting): StepSetting => { settings.add(layer); return layer }
export const isStepSetting = (layer: object): layer is StepSetting => settings.has(layer)

/**
 * A pass on your machine is signed with your SSH key, and the signature goes to the project's host:
 *
 *     test.pipe(Effect.provide(CI.signed))
 *
 * The host takes it only where `main`'s `ci.ts` says `CI.trust`.
 */
export const signed: StepSetting = setting(Layer.succeed(Signed, true))

const publicKey = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/
/** A key without its comment. */
export const keyOf = (line: string): string => line.trim().split(/\s+/).slice(0, 2).join(" ")

/**
 * The host takes a pass one of these keys signed, for exactly the same files, and doesn't run the step:
 *
 *     export default CI.on(["Push", "MergeQueue"], checks).pipe(CI.provide(CI.signed, CI.trust({ sam: "ssh-ed25519 AAAA…" })))
 *
 * It is a person's word: whoever holds the key can sign a pass that never ran. The `ci.ts` that `main` is at decides whose counts.
 */
export const trust = (keys: TrustedKeys): StepSetting => {
  for (const [name, key] of Object.entries(keys)) {
    if (!publicKey.test(keyOf(key))) throw new Error(`CI.trust: the key of ${name} isn't an SSH ed25519 public key, such as ~/.ssh/id_ed25519.pub holds`)
  }
  return setting(Layer.succeed(Trusted, Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, keyOf(key)]))))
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
