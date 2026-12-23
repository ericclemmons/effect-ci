// Which steps a run will start, and what they will ask, as far as the workflow's text says. No code of it runs.
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type { NodePath, Scope } from "@babel/traverse"
import * as CI from "@effect-ci/ci"
import { matchesCondition, type StepsAhead } from "@effect-ci/ci/internal"
import { projectFile } from "./changed-variables.ts"

interface Module { readonly path: string; readonly program: NodePath }
const sdk = ["effect-ci", "@effect-ci/ci"]
/** What of the SDK is, or makes, a step or a question. */
const makers = ["step", "workflow", "on", "approval", "workspace", "Toolchain", "fromPackageJson"]
/** Other packages that start none. */
const plain = /^(node:|effect(\/|$)|@effect\/|effect-ci(\/|$)|@effect-ci\/ci(\/|$))/
const nameOf = (key: unknown): string | undefined => {
  const { name, value } = key as { readonly name?: unknown; readonly value?: unknown }
  return typeof name === "string" ? name : typeof value === "string" ? value : undefined
}
const isLoop = (at: NodePath): boolean => at.isLoop() || at.isSwitchStatement() || at.isTryStatement() || at.isLabeledStatement()
const children = (at: NodePath): ReadonlyArray<NodePath> => {
  const found: Array<NodePath> = []
  at.traverse({ enter(child) { found.push(child); child.skip() } })
  return found
}

/**
 * Reads ci.ts, and the project's files it imports, for one event. What it lists surely comes: a step in an `if` it can't
 * decide, in a loop, or after a possible early `return` isn't listed, and `more` says so. Undefined: it can't be read.
 */
export const stepsAhead = (entry: string, targets: ReadonlyArray<string>) => (event: CI.Event): StepsAhead | undefined => {
  try { return read(resolve(entry), targets.length ? targets : ["default"], event) } catch { return undefined }
}

const read = (entry: string, targets: ReadonlyArray<string>, event: CI.Event): StepsAhead => {
  const require = createRequire(import.meta.url)
  const { parse } = require("@babel/parser") as typeof import("@babel/parser")
  const { default: traverse } = require("@babel/traverse") as typeof import("@babel/traverse")
  const modules = new Map<string, Module>(), fileOf = new Map<Scope, string>()
  const load = (path: string): Module => {
    const known = modules.get(path)
    if (known) return known
    let program: NodePath | undefined
    traverse(parse(readFileSync(path, "utf8"), { sourceType: "unambiguous", plugins: ["typescript"] }), { Program(at) { program = at; at.stop() } })
    const module = { path, program: program! }
    modules.set(path, module)
    fileOf.set(module.program.scope, path)
    return module
  }

  const steps: Array<StepsAhead["steps"][number]> = [], started = new Set<string>()
  let more = false
  /** What a function's first parameter holds. */
  const given = new Map<unknown, unknown>()

  /** What a module of the project exports under a name. */
  const exported = (path: string, name: string): NodePath | undefined => {
    const { program } = load(path)
    for (const statement of program.get("body") as Array<NodePath>) {
      if (name === "default" && statement.isExportDefaultDeclaration()) return statement.get("declaration") as NodePath
      if (!statement.isExportNamedDeclaration()) continue
      const from = statement.node.source && projectFile(path, statement.node.source.value)
      for (const item of statement.get("specifiers")) {
        if (!item.isExportSpecifier() || nameOf(item.node.exported) !== name) continue
        if (statement.node.source) return from ? exported(from, nameOf(item.node.local)!) : undefined
        return bound(program.scope, nameOf(item.node.local)!)
      }
      if (!statement.node.source && nameOf((statement.node.declaration as { id?: unknown } | null)?.id ?? {}) === name) return bound(program.scope, name)
      if (statement.get("declaration") instanceof Object && (statement.get("declaration") as NodePath).isVariableDeclaration()
        && Object.hasOwn((statement.get("declaration") as NodePath).getBindingIdentifiers(), name)) return bound(program.scope, name)
    }
    return undefined
  }
  /** What a name stands for, when it is one thing for the whole run. */
  const bound = (scope: Scope, name: string): NodePath | undefined => {
    const binding = scope.getBinding(name)
    if (!binding?.constant) return undefined
    const { path } = binding, from = path.parentPath
    if (binding.kind === "module" && from?.isImportDeclaration()) {
      const file = projectFile(fileOf.get(path.scope.getProgramParent())!, from.node.source.value)
      if (!file || path.isImportNamespaceSpecifier()) return undefined
      return value(exported(file, path.isImportSpecifier() ? nameOf(path.node.imported)! : "default"))
    }
    if (path.isVariableDeclarator()) return path.get("id").isIdentifier() ? value(path.get("init") as NodePath) : undefined
    return path.isFunctionDeclaration() ? path : undefined
  }
  /** The expression itself: past names, imports, `as` and parentheses. */
  const value = (at: NodePath | undefined): NodePath | undefined => {
    if (!at?.node) return undefined
    if (at.isTSAsExpression() || at.isTSSatisfiesExpression() || at.isTSNonNullExpression() || at.isParenthesizedExpression()) return value(at.get("expression") as NodePath)
    if (at.isIdentifier()) return bound(at.scope, at.node.name)
    if (at.isMemberExpression() && !at.node.computed) {
      const object = at.get("object")
      const binding = object.isIdentifier() ? at.scope.getBinding(object.node.name) : undefined
      if (!binding?.path.isImportNamespaceSpecifier()) return at
      const file = projectFile(fileOf.get(binding.path.scope.getProgramParent())!, (binding.path.parent as { source: { value: string } }).source.value)
      return file ? value(exported(file, nameOf(at.node.property)!)) : at
    }
    return at
  }
  const isSdk = (at: NodePath, name: string): boolean => sdk.some(source => at.referencesImport(source, name))
  const args = (at: NodePath | undefined): ReadonlyArray<NodePath> => at?.isCallExpression() ? at.get("arguments") as Array<NodePath> : []
  const called = (at: NodePath | undefined, ...names: ReadonlyArray<string>): boolean =>
    !!at?.isCallExpression() && names.some(name => isSdk(at.get("callee") as NodePath, name))
  const text = (at: NodePath | undefined): string | undefined => {
    const found = value(at)
    return found?.isStringLiteral() ? found.node.value
      : found?.isTemplateLiteral() && !found.node.expressions.length ? found.node.quasis[0]!.value.cooked ?? undefined : undefined
  }
  const property = (at: NodePath | undefined, name: string): NodePath | undefined => {
    const object = value(at)
    if (!object?.isObjectExpression()) return undefined
    for (const item of object.get("properties")) {
      if ((!item.isObjectProperty() && !item.isObjectMethod()) || item.node.computed || nameOf(item.node.key) !== name) continue
      return item.isObjectMethod() ? item : item.get("value") as NodePath
    }
    return undefined
  }

  /** A value the event or the text gives, in a holder: undefined is one too. */
  const known = (at: NodePath): { readonly is: unknown } | undefined => {
    if (at.isStringLiteral() || at.isBooleanLiteral() || at.isNumericLiteral()) return { is: at.node.value }
    if (at.isMemberExpression() && !at.node.computed) {
      const from = known(at.get("object")), name = nameOf(at.node.property)!
      return from && from.is instanceof Object ? { is: (from.is as Record<string, unknown>)[name] } : undefined
    }
    if (at.isIdentifier()) {
      const binding = at.scope.getBinding(at.node.name)
      if (!binding?.constant) return undefined
      if (binding.kind !== "param") { const found = bound(at.scope, at.node.name); return found && !found.isIdentifier() && !found.isMemberExpression() ? known(found) : undefined }
      const [parameter] = (binding.scope.path.node as { params?: ReadonlyArray<object> }).params ?? []
      if (!given.has(binding.scope.path.node)) return undefined
      const holds = given.get(binding.scope.path.node) as Record<string, unknown>
      if (parameter === binding.identifier) return { is: holds }
      const { type, properties } = parameter as { readonly type: string; readonly properties: ReadonlyArray<{ readonly key?: unknown; readonly value?: unknown }> }
      const field = type === "ObjectPattern" ? properties.find(item => item.value === binding.identifier) : undefined
      return field ? { is: holds[nameOf(field.key)!] } : undefined
    }
    if (at.isUnaryExpression({ operator: "!" })) { const of = known(at.get("argument")); return of && { is: !of.is } }
    if (at.isBinaryExpression() && ["===", "!=="].includes(at.node.operator)) {
      const left = known(at.get("left") as NodePath), right = known(at.get("right"))
      return left && right && { is: (left.is === right.is) === (at.node.operator === "===") }
    }
    if (at.isLogicalExpression() && at.node.operator !== "??") {
      const left = known(at.get("left")), right = known(at.get("right")), ends = at.node.operator === "||"
      if ((left && !!left.is === ends) || (right && !!right.is === ends)) return { is: ends }
      return left && right && { is: !ends }
    }
    return undefined
  }
  const condition = (at: NodePath | undefined): CI.Condition | undefined => {
    const found = value(at)
    if (!found?.isCallExpression()) return undefined
    const callee = found.get("callee") as NodePath
    if (!callee.isMemberExpression() || !isSdk(callee.get("object"), "Condition")) return undefined
    const kind = nameOf(callee.node.property)
    if (kind === "event" || kind === "ref") {
      const names = args(found).map(text)
      return names.every(name => name !== undefined) ? CI.Condition[kind](...names) : undefined
    }
    const inner = args(found).map(condition)
    if (!inner.every(one => one !== undefined)) return undefined
    return kind === "all" || kind === "any" ? CI.Condition[kind](...inner) : kind === "not" && inner[0] ? CI.Condition.not(inner[0]) : undefined
  }

  /** Whether running this may start a step or ask something that isn't read here. */
  const mayStart = (at: NodePath, seen = new Set<unknown>(), later = at.isFunction()): boolean => {
    if (seen.has(at.node)) return false
    seen.add(at.node)
    // A `yield*` in the line itself has run by then, and what a step returned is not a step.
    if (at.isYieldExpression() && !later) return false
    if ((at.isMemberExpression() || at.isIdentifier()) && makers.some(name => isSdk(at, name))) return true
    if (at.isMemberExpression() || at.isObjectProperty()) {
      const found = at.isMemberExpression() ? value(at) : undefined
      if (found && found !== at) return mayStart(found, seen)
      return (at.isMemberExpression() ? [at.get("object") as NodePath, ...at.node.computed ? [at.get("property") as NodePath] : []] : [at.get("value") as NodePath]).some(each => mayStart(each, seen, later || each.isFunction()))
    }
    if (at.isIdentifier()) {
      const binding = at.scope.getBinding(at.node.name)
      if (!binding) return false
      const { path } = binding, from = path.parentPath
      if (binding.kind === "param") return false
      if (from?.isImportDeclaration()) {
        if (plain.test(from.node.source.value)) return false
        const found = bound(at.scope, at.node.name)
        return !found || mayStart(found, seen)
      }
      if (!binding.constant) return true
      if (path.isVariableDeclarator()) { const init = path.get("init") as NodePath; return !!init.node && mayStart(init, seen) }
      return mayStart(path, seen)
    }
    return children(at).some(child => mayStart(child, seen, later || child.isFunction()))
  }

  /** What running this effect starts, in order. */
  const effect = (at: NodePath): void => {
    const found = value(at)
    if (!found) { if (mayStart(at)) more = true; return }
    if (found.isConditionalExpression()) {
      const test = known(found.get("test"))
      if (test) effect(found.get(test.is ? "consequent" : "alternate") as NodePath)
      else if (mayStart(found)) more = true
      return
    }
    if (found.isFunction()) return void body(found)
    if (isSdk(found, "workspace")) return start("install")
    if (!found.isCallExpression()) { if (mayStart(found)) more = true; return }
    const callee = found.get("callee") as NodePath, given = args(found)
    if (called(found, "step")) return step(found)
    if (called(found, "when")) return when(given[0]!, given[1])
    if (called(found, "always", "optional", "rollback")) return effect(given[0]!)
    if (called(found, "workflow")) return workflow(given[1]!)
    if (called(found, "on")) return on(given)
    if (called(found, "approval")) return question(given[0])
    if (called(found, "all") || callee.referencesImport("effect/Effect", "all") || (callee.isMemberExpression() && nameOf(callee.node.property) === "all" && callee.get("object").referencesImport("effect", "Effect"))) {
      const list = value(given[0])
      const each = list?.isArrayExpression() ? list.get("elements") as Array<NodePath>
        : list?.isObjectExpression() ? list.get("properties").map(item => item.isObjectProperty() ? item.get("value") as NodePath : item) : undefined
      if (each?.every(item => item.isExpression())) each.forEach(effect)
      else more = true
      return
    }
    if (callee.isMemberExpression()) {
      const name = nameOf(callee.node.property), object = callee.get("object")
      if (name === "pipe") return pipe(object, given)
      // Outside a step, a command is a step of its own.
      if (name === "exec" && !inside) more = true
      const service = object.isIdentifier() ? object.scope.getBinding(object.node.name)?.path : undefined
      const init = service?.isVariableDeclarator() ? service.get("init") as NodePath : object
      if (name === "request" && init.isYieldExpression() && isSdk(init.get("argument") as NodePath, "Approval")) return question(given[0])
    }
    if (mayStart(found)) more = true
  }
  /** `self.pipe(through…)`. */
  const pipe = (self: NodePath, through: ReadonlyArray<NodePath>): void => {
    const [last] = through.slice(-1), rest = through.slice(0, -1)
    if (!last) return effect(self)
    const before = () => pipe(self, rest)
    if (called(last, "when")) return when(before, args(last)[0], self)
    // `Effect.flatMap(() => deploy)` starts more than what it is called on. An undo step comes only after a failure.
    if (!called(last, "rollback") && mayStart(last)) more = true
    before()
  }
  const when = (does: NodePath | (() => void), on: NodePath | undefined, self = does as NodePath): void => {
    const asked = condition(on)
    if (!asked) { more = true; return }
    if (matchesCondition(asked, event)) return typeof does === "function" ? does() : effect(does)
    let found = value(self)
    while (found?.isCallExpression() && !called(found, "step")) {
      const callee = found.get("callee") as NodePath
      found = value(callee.isMemberExpression() && nameOf(callee.node.property) === "pipe" ? callee.get("object") : args(found)[0])
    }
    const id = found && text(args(found)[0])
    if (id === undefined) more = true
    else if (!steps.some(line => "step" in line && line.step === id)) steps.push({ step: id, skipped: true })
  }
  const question = (request: NodePath | undefined): void => {
    const title = text(property(request, "title"))
    if (title === undefined) more = true
    else steps.push({ question: title })
  }
  const step = (at: NodePath): void => {
    const [name, does] = args(at), id = text(name)
    if (id === undefined || !does) { more = true; return }
    start(id, does)
  }
  let inside = 0
  /** What a step needs and asks, then the step. */
  const start = (id: string, does?: NodePath): void => {
    if (started.has(id)) return
    started.add(id)
    inside++
    if (does) effect(does)
    inside--
    const skipped = steps.findIndex(line => "step" in line && line.step === id)
    if (skipped >= 0) steps.splice(skipped, 1)
    steps.push({ step: id })
  }
  const workflow = (does: NodePath): void => {
    const found = value(does)
    if (found?.isFunction()) given.set(found.node, { event })
    effect(does)
  }
  const on = ([first, shared]: ReadonlyArray<NodePath>): void => {
    const tags = value(first)
    let handler: NodePath | undefined
    if (tags?.isArrayExpression()) {
      const names = (tags.get("elements") as Array<NodePath>).map(text)
      if (names.includes(undefined)) { more = true; return }
      handler = names.includes(event._tag) ? shared : undefined
    } else if (tags?.isObjectExpression() && tags.get("properties").every(item => !item.isSpreadElement() && !item.node.computed)) handler = property(tags, event._tag)
    else { more = true; return }
    if (!handler) return
    const found = value(handler)
    if (found?.isFunction()) given.set(found.node, event)
    effect(handler)
  }

  /** A function's code, line by line. An effect it returns runs, unless it is a generator. */
  const body = (at: NodePath): void => {
    if (!at.isFunction()) return
    if (at.node.async) { if (children(at).some(child => mayStart(child))) more = true; return }
    const does = at.get("body") as NodePath
    if (!does.isBlockStatement()) return effect(does)
    lines(does.get("body"), !at.node.generator)
  }
  /** True: the code ends here, or may. */
  const lines = (all: ReadonlyArray<NodePath>, returns: boolean): boolean => {
    for (const line of all) if (statement(line, returns)) return true
    return false
  }
  const mayEnd = (at: NodePath): boolean => {
    let ends = at.isReturnStatement() || at.isThrowStatement()
    at.traverse({ Function(inner) { inner.skip() }, ReturnStatement() { ends = true }, ThrowStatement() { ends = true } })
    return ends
  }
  const statement = (at: NodePath, returns: boolean): boolean => {
    if (at.isFunctionDeclaration()) return false
    if (at.isBlockStatement()) return lines(at.get("body"), returns)
    if (at.isReturnStatement()) {
      const result = at.get("argument") as NodePath
      if (result.node) { expression(result); if (returns) effect(result) }
      return true
    }
    if (at.isIfStatement()) {
      expression(at.get("test"))
      const test = known(at.get("test"))
      const does = at.get(test?.is ? "consequent" : "alternate") as NodePath
      if (test) return does.node ? statement(does, returns) : false
    }
    if (at.isIfStatement() || isLoop(at)) {
      const ends = mayEnd(at)
      if (ends || starts(at)) more = true
      return ends
    }
    expression(at)
    return at.isThrowStatement()
  }
  /** Whether code that may or may not run holds a `yield*` that starts something. */
  const starts = (at: NodePath): boolean => {
    let found = at.isYieldExpression() && mayStart(at.get("argument") as NodePath)
    at.traverse({ Function(inner) { inner.skip() }, YieldExpression(inner) { if (mayStart(inner.get("argument") as NodePath)) found = true } })
    return found
  }
  /** Every `yield*` of a line, in the order they run. */
  const expression = (at: NodePath): void => {
    if (!at.node || at.isFunction()) return
    if (at.isConditionalExpression() || at.isLogicalExpression()) {
      const first = at.get(at.isConditionalExpression() ? "test" : "left") as NodePath
      expression(first)
      const test = known(first)
      const does = at.isConditionalExpression() ? at.get(test?.is ? "consequent" : "alternate") : at.get("right")
      if (at.isConditionalExpression() && test) return expression(does as NodePath)
      if (children(at).some(child => child.node !== first.node && starts(child))) more = true
      return
    }
    children(at).forEach(expression)
    if (at.isYieldExpression() && at.node.delegate) effect(at.get("argument") as NodePath)
  }

  for (const target of targets) {
    const found = value(exported(entry, target))
    if (found) effect(found)
    else more = true
  }
  return { steps, ...(more ? { more: true as const } : {}) }
}
