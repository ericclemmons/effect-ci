// What a step changed of the variables that the workflow's code, or another step, goes by: on a host each step runs in
// a process of its own, so nothing else ever sees that.
import { Session, type Runtime } from "node:inspector"
import { isStep, stepIdOf } from "@effect-ci/ci/internal"
import { isSdk } from "./sdk-loader.ts"

const slot = Symbol.for("effect-ci.shared-state")
const handed = globalThis as unknown as { [slot]?: { give: unknown; got: ReadonlyArray<unknown> } }
/** Past this many values it isn't looked at further. */
const limit = 500_000
class TooMuch extends Error {}

const identities = new WeakMap<object, number>()
let identified = 0
const identity = (value: object): number => { let id = identities.get(value); if (id === undefined) identities.set(value, id = ++identified); return id }
/** Whose code a function is: the project's, Effect's, this SDK's, or another package's. */
type Owner = "project" | "effect" | "sdk" | "other"
interface Variable { readonly name: string; readonly value: unknown }
interface Scope { readonly key: string; readonly variables: ReadonlyArray<Variable> }

/** Reads what functions close over, which only V8 can tell. */
class Reader {
  readonly #session = new Session()
  readonly #urls = new Map<string, string>()
  readonly #modules = new Map<string, Scope>()
  readonly #sdk: (url: string) => boolean
  constructor(sdk: (url: string) => boolean) {
    this.#sdk = sdk
    this.#session.connect()
    this.#session.on("Debugger.scriptParsed", ({ params }) => { this.#urls.set(params.scriptId, params.url) })
    this.#session.post("Debugger.enable")
    handed[slot] = { give: undefined, got: [] }
  }
  close(): void { delete handed[slot]; this.#session.disconnect() }
  #properties(objectId: string): Runtime.GetPropertiesReturnType {
    let found: Runtime.GetPropertiesReturnType | undefined, failed: Error | null = null
    this.#session.post("Runtime.getProperties", { objectId, ownProperties: true }, (error, result) => { failed = error; found = result })
    if (!found) throw failed ?? new Error("The inspector gave no answer")
    return found
  }
  #remote(value: object): string {
    handed[slot]!.give = value
    let id = ""
    this.#session.post("Runtime.evaluate", { expression: `globalThis[Symbol.for("effect-ci.shared-state")].give` }, (_, answer) => { id = answer.result.objectId! })
    return id
  }
  /** The values themselves, for those the inspector describes. */
  #values(objectId: string, described: ReadonlyArray<Runtime.RemoteObject | undefined>): ReadonlyArray<unknown> {
    this.#session.post("Runtime.callFunctionOn", { objectId, functionDeclaration: `function (...values) { globalThis[Symbol.for("effect-ci.shared-state")].got = values }`,
      arguments: described.map((each) => each?.objectId ? { objectId: each.objectId } : each?.unserializableValue ? { unserializableValue: each.unserializableValue } : { value: each?.value }) })
    return handed[slot]!.got
  }
  /** What a class keeps in `#fields`. */
  hidden(value: object): ReadonlyArray<Variable> {
    const id = this.#remote(value), fields = (this.#properties(id) as { readonly privateProperties?: ReadonlyArray<{ readonly name: string; readonly value?: Runtime.RemoteObject }> }).privateProperties ?? []
    const values = this.#values(id, fields.map((field) => field.value))
    return fields.map(({ name }, at) => ({ name, value: values[at] }))
  }
  scopes(value: Function): { readonly owner: Owner; readonly scopes: ReadonlyArray<Scope> } {
    const id = this.#remote(value), internal = this.#properties(id).internalProperties ?? []
    const place = internal.find(({ name }) => name === "[[FunctionLocation]]")?.value?.value as { readonly scriptId: string } | undefined
    const url = place && this.#urls.get(place.scriptId), list = internal.find(({ name }) => name === "[[Scopes]]")?.value?.objectId
    const owner = !url?.startsWith("file:") ? "other" : /\/node_modules\/effect\//.test(url) ? "effect" : this.#sdk(url) ? "sdk" : url.includes("/node_modules/") ? "other" : "project"
    if (!list || owner === "other") return { owner, scopes: [] }
    return { owner, scopes: this.#properties(list).result.flatMap((entry, at): ReadonlyArray<Scope> => {
      const kind = entry.value?.description ?? "", scope = entry.value?.objectId
      const module = kind === "Module"
      if (!scope || !/^\d+$/.test(entry.name) || kind === "Global" || kind.startsWith("Script") || (module && owner !== "project")) return []
      const known = module ? this.#modules.get(url!) : undefined
      if (known) return [known]
      const found = this.#properties(scope).result, values = this.#values(scope, found.map((each) => each.value))
      const read = { key: module ? url! : `${identity(value)}:${at}`, variables: found.map(({ name }, at) => ({ name, value: values[at] })) }
      if (module) this.#modules.set(url!, read)
      return [read]
    }) }
  }
}

/** Every variable `roots` go by, with what it holds. `own`: steps this process runs, whose own variables are theirs. */
const read = (roots: ReadonlyArray<unknown>, own: ReadonlySet<string>, sdk: (url: string) => boolean): ReadonlyMap<string, { readonly name?: string; readonly holds: string }> => {
  const reader = new Reader(sdk), found = new Map<string, { readonly name?: string; readonly holds: string }>(), functions = new Set<Function>(), later: Array<Function> = []
  let count = 0
  /** What `value` holds, as text; functions in it are looked at later. */
  const describe = (value: unknown): string => {
    const seen = new Map<object, number>(), parts: Array<string> = [], left: Array<unknown> = [value]
    while (left.length) {
      const each = left.pop()
      if (++count > limit) throw new TooMuch()
      if (typeof each !== "object" && typeof each !== "function" || each === null) { parts.push(typeof each === "string" ? JSON.stringify(each) : typeof each === "symbol" ? String(each) : Object.is(each, -0) ? "-0" : `${typeof each}:${String(each)}`); continue }
      const before = seen.get(each)
      if (before !== undefined) { parts.push(`@${before}`); continue }
      seen.set(each, seen.size)
      if (isStep(each) && own.has(stepIdOf(each)!)) { parts.push("own step"); continue }
      if (typeof each === "function") {
        parts.push(`f${identity(each)}`)
        if (!functions.has(each)) { functions.add(each); later.push(each) }
      }
      if (ArrayBuffer.isView(each)) { parts.push(Buffer.from(each.buffer, each.byteOffset, each.byteLength).toString("base64")); continue }
      if (each instanceof Date) { parts.push(`date ${each.getTime()}`); continue }
      if (each instanceof Promise || each instanceof WeakMap || each instanceof WeakSet || each instanceof WeakRef) { parts.push(`o${identity(each)}`); continue }
      const made = typeof each === "function" ? undefined : (Object.getPrototypeOf(each) as { constructor?: Function } | null)?.constructor
      const native = made === undefined || [Object, Array, Map, Set, Error, RegExp, URL].includes(made as never)
      const owner = native ? undefined : reader.scopes(made).owner
      // A client of another package changes in itself with each use.
      if (owner === "other" && made!.name !== "EventEmitter") { parts.push(`o${identity(each)}`); continue }
      parts.push(made?.name ?? "")
      if (each instanceof RegExp || each instanceof URL) parts.push(String(each))
      if (each instanceof Map) { parts.push("map", String(each.size)); for (const [key, inside] of [...each].reverse()) left.push(inside, key) }
      if (each instanceof Set) { parts.push("set", String(each.size)); left.push(...[...each].reverse()) }
      if (owner === "project" && /#[\p{L}_$]/u.test(made!.toString())) for (const { name, value } of reader.hidden(each)) { parts.push(name); left.push(value) }
      const names = Reflect.ownKeys(each)
      parts.push(`{${names.length}`)
      for (const name of names.reverse()) {
        if (typeof each === "function" && (name === "prototype" || name === "length" || name === "name" || name === "arguments" || name === "caller")) continue
        const property = Object.getOwnPropertyDescriptor(each, name)
        if (!property) continue
        // A module's own export that nothing set yet throws when read; a getter is code, not a value.
        if (!("value" in property)) { left.push(property.get, property.set); parts.push(`get ${String(name)}`); continue }
        left.push(property.value)
        parts.push(String(name))
      }
    }
    return parts.join("\0")
  }
  try {
    for (const root of roots) describe(root)
    for (let each = later.pop(); each; each = later.pop()) {
      const { owner, scopes } = reader.scopes(each), uses = new Set(each.toString().match(/[\p{L}_$][\p{L}\p{N}_$]*/gu))
      for (const { key, variables } of scopes) for (const { name, value } of variables) {
        if (!uses.has(name) || found.has(`${key}:${name}`)) continue
        // Before what's in it: it may hold itself.
        found.set(`${key}:${name}`, { holds: "" })
        const holds = describe(value)
        if (owner !== "sdk") found.set(`${key}:${name}`, { ...(owner === "project" ? { name } : {}), holds })
      }
    }
    return found
  } finally { reader.close() }
}

/** Reads it all now. `changed` says which variable is another one since, if any. */
export const watchShared = (roots: ReadonlyArray<unknown>, own: ReadonlySet<string>, sdk: (url: string) => boolean = isSdk): { readonly changed: () => string | undefined } => {
  const tooMuch = "so many values that a host can't compare them"
  const readNow = () => { try { return read(roots, own, sdk) } catch (error) { if (error instanceof TooMuch) return undefined; throw error } }
  const before = readNow()
  return { changed: () => {
    const now = before && readNow()
    if (!before || !now) return tooMuch
    const others = [...now].filter(([key, { holds }]) => before.has(key) && before.get(key)!.holds !== holds)
    return others.length ? others.find(([, { name }]) => name !== undefined)?.[1].name ?? "a value they share" : undefined
  } }
}
