import * as Fiber from "effect/Fiber"
import type * as Context from "effect/Context"

/**
 * What a step returned, as a host tells it to the other Containers and to the workflow's code.
 * `sealed`: text from a step with a secret, which only a step that takes it gets. `hidden`: no one can get it.
 */
export type Given =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "workspace" }
  | { readonly kind: "sealed" }
  | { readonly kind: "hidden"; readonly why: string }
/** Plain data, exactly: `undefined`, `-0`, a missing name and the order of names all count. Kept as JSON. */
type Packed = string | number | boolean | null | { readonly is: string } | ReadonlyArray<Packed> | { readonly of: ReadonlyArray<readonly [name: string, value: Packed]> }

const limit = 16 * 1024
const pack = (value: unknown, holders: ReadonlyArray<unknown> = []): Packed => {
  if (value === undefined) return { is: "undefined" }
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0) ? value : { is: Object.is(value, -0) ? "-0" : String(value) }
  if (typeof value !== "object") throw new Error(`a ${typeof value}`)
  if (holders.includes(value)) throw new Error("an object that holds itself")
  const inside = [...holders, value]
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new Error("a list with gaps or names")
    return value.map((each) => pack(each, inside))
  }
  const prototype = Object.getPrototypeOf(value)
  if ((prototype !== null && Object.getPrototypeOf(prototype) !== null) || Object.getOwnPropertySymbols(value).length) throw new Error(`a ${value.constructor?.name || "class instance"}`)
  const names = Object.getOwnPropertyNames(value)
  if (names.some((name) => { const { get, set, enumerable } = Object.getOwnPropertyDescriptor(value, name)!; return get || set || !enumerable })) throw new Error("an object with getters or hidden names")
  return { of: names.map((name) => [name, pack((value as Record<string, unknown>)[name], inside)] as const) }
}
/** What the workflow's code can decide by, whoever returned it: no text in it. */
export const isPlain = (value: string): boolean => { const packed = JSON.parse(value) as Packed; return packed === null || typeof packed === "boolean" || typeof packed === "number" || (typeof packed === "object" && "is" in packed) }
export const nothing: Given = { kind: "value", value: '{"is":"undefined"}' }
export const unpack = (text: string): unknown => unpacked(JSON.parse(text) as Packed)
const unpacked = (packed: Packed): unknown => {
  if (packed === null || typeof packed !== "object") return packed
  if (Array.isArray(packed)) return packed.map(unpacked)
  if ("is" in packed) return packed.is === "undefined" ? undefined : Number(packed.is)
  const value: Record<string, unknown> = {}
  for (const [name, each] of (packed as { readonly of: ReadonlyArray<readonly [string, Packed]> }).of) Object.defineProperty(value, name, { value: unpacked(each), enumerable: true, writable: true, configurable: true })
  return value
}

/** The ways a secret may stand in a text as it is. One made from it (a session token) can't be told. */
const written = (secret: string): ReadonlyArray<string> => {
  const base64 = Buffer.from(secret).toString("base64").replace(/=+$/, "")
  return [secret, encodeURIComponent(secret), base64, base64.replaceAll("+", "-").replaceAll("/", "_"), Buffer.from(secret).toString("hex")]
}
/** `value` for a host. `secrets`: those its step was given, when it was given any: then text is sealed, whatever it says. */
export const give = (value: unknown, workspace: (value: unknown) => boolean, secrets?: ReadonlyArray<string>): { readonly given: Given; readonly sealed?: string } => {
  if (workspace(value)) return { given: { kind: "workspace" } }
  let packed: Packed
  try { packed = pack(value) } catch (error) { return { given: { kind: "hidden", why: `it's ${(error as Error).message}` } } }
  const text = JSON.stringify(packed)
  if (text.length > limit) return { given: { kind: "hidden", why: `it's over ${limit / 1024} KB` } }
  if (!secrets || isPlain(text)) return { given: { kind: "value", value: text } }
  const plain = [text, ...texts(packed)]
  if (secrets.some((secret) => secret && written(secret).some((form) => plain.some((each) => each.includes(form))))) return { given: { kind: "hidden", why: "it holds a secret of that step" } }
  return { given: { kind: "sealed" }, sealed: text }
}
const texts = (packed: Packed): ReadonlyArray<string> => typeof packed === "string" ? [packed] : packed === null || typeof packed !== "object" || "is" in packed ? []
  : Array.isArray(packed) ? packed.flatMap(texts) : (packed as { readonly of: ReadonlyArray<readonly [string, Packed]> }).of.flatMap(([name, each]) => [name, ...texts(each)])
export const sameGiven = (one: Given | undefined, other: Given | undefined): boolean => JSON.stringify(one) === JSON.stringify(other)

/** Stands for a value that isn't known here. `used` hears each use of it, and in what: reading a name of it, to hand
 * that on, is only `reads`. What `used` throws, the code gets. */
export const standIn = (used: (context: Context.Context<never> | undefined, what: "reads" | "uses") => void): unknown => {
  const use = (what: "reads" | "uses") => used(Fiber.getCurrent()?.context as Context.Context<never> | undefined, what)
  const make = (): unknown => new Proxy(function () {}, {
    get: (_, name) => {
      if (name === "then") return undefined
      if (name === Symbol.toPrimitive) return () => (use("uses"), "a value only a run knows")
      if (typeof name === "symbol") { use("uses"); return name === Symbol.iterator ? function* () {} : undefined }
      use("reads")
      return make()
    },
    apply: () => (use("uses"), make()), construct: () => (use("uses"), make() as object),
    has: () => (use("uses"), true), ownKeys: () => (use("uses"), ["prototype"]), set: () => (use("uses"), true), deleteProperty: () => (use("uses"), true),
    getPrototypeOf: () => (use("uses"), Function.prototype),
  })
  return make()
}
