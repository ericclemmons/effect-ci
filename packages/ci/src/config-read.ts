/**
 * Reads an Effect `Config` for a step: its value, the variables it read by name, and whether it is a
 * secret (its value is `Redacted`). `CI.env` and a Config yielded in a step both come through here.
 */
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"

export interface ConfigRead {
  readonly exit: Exit.Exit<unknown, unknown>
  /** Each variable it asked for, and what it got. */
  readonly names: ReadonlyMap<string, string | undefined>
}

/** Parses `config`, taking each variable's value from `lookup`. `known` lists the names a prefix may hold: none in a plan, which can't list its Container's. */
export const readConfig = (config: Config.Config<unknown>, lookup: (name: string) => Effect.Effect<string | undefined>, known: Record<string, string | undefined>): Effect.Effect<ConfigRead> =>
  Effect.suspend(() => {
    const names = new Map<string, string | undefined>()
    const shape = ConfigProvider.fromEnvRecord(known)
    const provider = ConfigProvider.make(path => Effect.gen(function* () {
      const node = yield* shape.load(path)
      if (path.length === 0) return node
      const name = path.map(String).join("_")
      const value = yield* lookup(name)
      // A prefix (`Config.nested`, a struct) is only a name on the way to its variables.
      if (value === undefined && node && node._tag !== "Value") return { ...node, value: undefined }
      names.set(name, value)
      return node && node._tag !== "Value" ? { ...node, value } : value === undefined ? undefined : ConfigProvider.makeValue(value)
    }))
    return Effect.map(Effect.exit(config.parse(provider)), exit => ({ exit, names }))
  })

/** Whether a Config's value is a secret; "mixed" when only part of it is, undefined when it holds nothing. */
export const kindOf = (value: unknown): "secret" | "plain" | "mixed" | undefined => {
  if (value === undefined || value === null) return undefined
  if (Redacted.isRedacted(value)) return "secret"
  if (Option.isOption(value)) return Option.isSome(value) ? kindOf(value.value) : undefined
  const parts = Array.isArray(value) ? value
    : typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value)) ? Object.values(value) : undefined
  if (!parts) return "plain"
  const kinds = new Set(parts.map(kindOf).filter(kind => kind !== undefined))
  return kinds.size > 1 ? "mixed" : [...kinds][0]
}

/** What a command gets for a Config's value: its text, or undefined to leave the variable unset. */
export const commandText = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined
  if (Option.isOption(value)) return Option.isSome(value) ? commandText(value.value) : undefined
  if (Redacted.isRedacted(value)) return commandText(Redacted.value(value))
  return String(value)
}
