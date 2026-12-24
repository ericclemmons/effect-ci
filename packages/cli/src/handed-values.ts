// Whether a workflow's own code may give its steps more than their turn: a variable it sets, a service it provides, a helper
// that does either. Then what the code used of the event counts for the steps too. If it only chooses which steps run,
// that is the plan's, and a step's pass stands for every event that gets to it.
import { builtinModules } from "node:module"
import type { Binding, NodePath } from "@babel/traverse"
import { changes, projectModules, type Module } from "./changed-variables.ts"
import { isSdk } from "./sdk-loader.ts"

const sdk = (specifier: string) => /^(effect-ci|@effect-ci\/[\w-]+)(\/|$)/.test(specifier) || (specifier.startsWith("file:") && isSdk(specifier))
type Program = import("@babel/parser").ParseResult["program"]

/** What of `Effect` only runs, orders or looks at steps. Anything else may set or provide something. What `provide` gets is looked at by
 * itself: `CI.container` is no input of a step, and any `Layer` or `Context` is. */
const orders = new Set(["all", "allSettled", "andThen", "as", "asVoid", "catch", "catchAll", "catchCause", "catchIf", "catchTag", "catchTags", "ensuring", "exit", "fail", "flatMap", "flatten", "fn", "forEach",
  "gen", "ignore", "isEffect", "log", "logDebug", "logError", "logInfo", "logWarning", "map", "mapError", "match", "matchEffect", "onError", "option", "orDie", "orElse", "orElseSucceed", "provide", "race", "result", "retry", "suspend",
  "succeed", "sync", "tap", "tapError", "timeout", "uninterruptible", "validate", "void", "when", "zip", "zipRight"])
const looks = new Set(["Array", "Cause", "Data", "Duration", "Exit", "Function", "Option", "Predicate", "Result", "Schedule", "String", "pipe"])
/** Methods that give a value and change nothing. */
const reads = new Set(["at", "changed", "concat", "endsWith", "entries", "every", "exec", "filter", "find", "flat", "flatMap", "get", "has", "includes", "indexOf", "join", "keys", "localeCompare", "map", "match", "matchAll", "padStart", "pipe",
  "readFile", "reduce", "replace", "replaceAll", "slice", "some", "split", "startsWith", "substring", "test", "toLowerCase", "toString", "toUpperCase", "trim", "values"])
const globals: Readonly<Record<string, true | ReadonlySet<string>>> = { String: true, Number: true, Boolean: true, Error: true, RegExp: true, Set: true, Map: true, Date: true, URL: true, URLSearchParams: true, parseInt: true, JSON: true, Math: true, console: true,
  Array: true, Object: new Set(["entries", "fromEntries", "keys", "values", "hasOwn"]) }
const nameOf = (node: unknown) => (node as { readonly name?: string; readonly value?: string }).name ?? (node as { readonly value?: string }).value ?? ""

class Hands extends Error {}
const hands = (what: string): never => { throw new Hands(what) }

/** What the workflow's code may hand to its steps, in a few words; undefined when it only chooses them. */
export const handedValues = (entry: string): string | undefined => {
  const { load, local, files } = projectModules(), seen = new Set<unknown>()
  const imported = (binding: Binding | undefined) => {
    const from = binding?.kind === "module" ? binding.path.parentPath : undefined
    return binding && from?.isImportDeclaration() ? { from: from.node.source.value, name: binding.path.isImportSpecifier() ? nameOf(binding.path.node.imported) : binding.path.isImportDefaultSpecifier() ? "default" : "*" } : undefined
  }
  /** What a call names of the SDK or of Effect: `CI.step`, or `step` imported by itself. */
  const known = (callee: NodePath): { readonly from: string; readonly name: string } | undefined => {
    const member = callee.isMemberExpression() ? callee : undefined, object = member ? member.get("object") : callee
    if (Array.isArray(object) || !object.isIdentifier()) return undefined
    const found = imported(object.scope.getBinding(object.node.name)), name = member && !member.node.computed ? nameOf(member.node.property) : ""
    if (!found || (member && !name)) return undefined
    if (sdk(found.from)) return { from: "sdk", name: found.name === "*" ? name : member ? "" : found.name }
    if (!/^effect(\/|$)/.test(found.from)) return undefined
    const module = found.from.slice("effect/".length) || (found.name === "*" ? "" : found.name)
    return { from: module, name: found.from.includes("/") && found.name !== "*" ? found.name : name }
  }
  /** Something this very function made: changing it reaches nobody else. */
  const own = (object: NodePath): boolean => {
    let root = object
    while (root.isMemberExpression()) root = root.get("object") as NodePath
    if (!root.isIdentifier()) return false
    const binding = root.scope.getBinding(root.node.name), made = binding?.path.isVariableDeclarator() ? binding.path.get("init") as NodePath : undefined
    return !!binding?.scope.getFunctionParent() && !!made && (made.isArrayExpression() || made.isObjectExpression() || made.isNewExpression())
  }
  const exported = (module: Module, name: string): void => {
    for (const statement of (module.program.path as NodePath<Program>).get("body")) {
      if (statement.isExportDefaultDeclaration() && name === "default") return look(module, statement, true)
      if (!statement.isExportNamedDeclaration()) continue
      for (const item of statement.get("specifiers")) {
        if (!item.isExportSpecifier() || nameOf(item.node.exported) !== name) continue
        const local_ = nameOf(item.node.local), source = statement.node.source
        if (!source) return follow(module, module.program.getBinding(local_), local_)
        const other = local(module.path, source.value)
        return other ? exported(other, local_) : hands(`${source.value}'s ${local_}`)
      }
    }
    follow(module, module.program.getBinding(name), name)
  }
  const follow = (module: Module, binding: Binding | undefined, name: string): void => {
    if (!binding) return void (name === "process" || name === "globalThis" ? undefined : Object.hasOwn(globals, name) || name === "undefined" || hands(name))
    if (binding.kind === "param" || seen.has(binding)) return
    seen.add(binding)
    const from = imported(binding)
    if (from) {
      if (sdk(from.from) || /^effect(\/|$)/.test(from.from)) return
      const other = local(module.path, from.from)
      if (!other) return hands(`${from.from}'s ${name}`)
      if (from.name === "*") { for (const each of Object.keys(other.program.bindings)) follow(other, other.program.getBinding(each), each); return }
      return exported(other, from.name)
    }
    // At the top of a file it is made while ci.ts loads, before there is an event.
    look(module, binding.path, !binding.scope.getFunctionParent() && !binding.path.isFunction())
  }
  /** `steps.lint`, of `import * as steps from "./ci.steps.ts"`: only that export. */
  const member = (module: Module, path: NodePath): boolean => {
    if (!path.isMemberExpression() || path.node.computed) return false
    const object = path.get("object") as NodePath, from = object.isIdentifier() ? imported(object.scope.getBinding(object.node.name)) : undefined
    const other = from?.name === "*" ? local(module.path, from.from) : undefined
    if (other) exported(other, nameOf(path.node.property))
    return !!other
  }
  /** `loading`: it runs as ci.ts loads. What the functions in it do still runs later. */
  const look = (module: Module, at: NodePath, loading: boolean): void => {
    const visit = (path: NodePath, loads: boolean): void => {
      if (path.isAssignmentExpression() || path.isUpdateExpression() || (path.isUnaryExpression() && path.node.operator === "delete")) {
        const to = path.get(path.isAssignmentExpression() ? "left" : "argument") as NodePath
        const inner = to.isIdentifier() && !!to.scope.getBinding(to.node.name)?.scope.getFunctionParent()
        if (!loads && !inner && !own(to)) hands("a variable it sets")
      }
      if (path.isTaggedTemplateExpression() && !loads) hands("a call")
      if (path.isCallExpression() || path.isNewExpression() || path.isOptionalCallExpression()) {
        const callee = path.get("callee") as NodePath, call = known(callee)
        if (call?.from === "sdk") {
          // What a step does is its own.
          if (call.name === "step") return
          if (!call.name) hands("a call")
        } else if (call) {
          if (!looks.has(call.from) && !(call.from === "Effect" && orders.has(call.name))) hands(`Effect's ${call.name}`)
        } else if (callee.isIdentifier()) {
          const binding = callee.scope.getBinding(callee.node.name), from = imported(binding)
          if (binding?.kind === "param") hands(callee.node.name)
          if (!binding ? !loads && !Object.hasOwn(globals, callee.node.name) : !!from && !local(module.path, from.from) && !(loads && node(from.from))) hands(callee.node.name)
          if (from && !local(module.path, from.from)) { for (const each of path.get("arguments") as ReadonlyArray<NodePath>) visit(each, loads); return }
        } else if (callee.isMemberExpression() || callee.isOptionalMemberExpression()) {
          const object = callee.get("object") as NodePath, name = nameOf(callee.node.property), of = object.isIdentifier() ? object.node.name : undefined
          const binding = of === undefined ? undefined : object.scope.getBinding(of), global = of !== undefined && !binding && Object.hasOwn(globals, of) ? globals[of] : undefined, from = imported(binding)
          if (from && loads && node(from.from)) { for (const each of path.get("arguments") as ReadonlyArray<NodePath>) visit(each, loads); return }
          // `CI.Condition.ref("refs/heads/main")`.
          const inner = object.isMemberExpression() ? object.get("object") as NodePath : object
          if (inner.isIdentifier() && sdk(imported(inner.scope.getBinding(inner.node.name))?.from ?? "")) { for (const each of path.get("arguments") as ReadonlyArray<NodePath>) visit(each, loads); return }
          if (member(module, callee)) { for (const each of path.get("arguments") as ReadonlyArray<NodePath>) visit(each, loads); return }
          if (callee.node.computed && !loads) hands("a call")
          if (!loads && !(global === true || (global && global.has(name)) || (!global && reads.has(name)) || (changes.has(name) && own(object)))) hands(name)
        // `Effect.fn("name")(function* () { … })`.
        } else if (!callee.isFunction() && !loads && !(callee.isCallExpression() && known(callee.get("callee") as NodePath)?.name === "fn")) hands("a call")
      }
      if (member(module, path)) return
      if (path.isIdentifier() && path.isReferencedIdentifier()) follow(module, path.scope.getBinding(path.node.name), path.node.name)
      const inside = loads && !path.isFunction()
      for (const child of children(path)) visit(child, inside)
    }
    if (at.isImportDeclaration()) return
    visit(at, loading)
  }
  try {
    const main = load(entry)
    if (!main) return undefined
    exported(main, "default")
    // Another workflow it exports, or makes elsewhere, may be the one that runs.
    for (const module of files(main)) module.program.path.traverse({ CallExpression(path) {
      const call = known(path.get("callee") as NodePath)
      if (call?.from === "sdk" && (call.name === "on" || call.name === "workflow")) look(module, path, !path.getFunctionParent())
    } })
    return undefined
  } catch (error) {
    return error instanceof Hands ? error.message : `its code can't be read: ${error instanceof Error ? error.message : String(error)}`
  }
}

const node = (specifier: string) => specifier.startsWith("node:") || builtinModules.includes(specifier)
const children = (path: NodePath): ReadonlyArray<NodePath> => {
  const all: NodePath[] = []
  path.traverse({ enter(child) { all.push(child); child.skip() } })
  return all
}
