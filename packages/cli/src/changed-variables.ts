// Which steps use a variable the workflow's code changes while it runs.
import { existsSync, readFileSync, statSync } from "node:fs"
import { createRequire, stripTypeScriptTypes } from "node:module"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isSdk } from "./sdk-loader.ts"
import type { ParseResult } from "@babel/parser"
import type { Binding, NodePath, Scope } from "@babel/traverse"

type Program = ParseResult["program"]

/** Calls that change what they are called on. */
export const changes = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin", "set", "add", "delete", "clear", "append"])
const iterates = new Set(["forEach", "map", "flatMap", "filter", "reduce", "some", "every", "find"])
const extensions = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"]

/** The project's own file an import names, if it is one. */
export const projectFile = (from: string, specifier: string): string | undefined => {
  if (!/^[./]/.test(specifier)) return undefined
  const base = resolve(dirname(from), specifier)
  const found = extensions.map(extension => base + extension).find(path => existsSync(path) && statSync(path).isFile())
  return found && !found.endsWith(".json") && !isSdk(pathToFileURL(found).href) ? found : undefined
}

/** Node says once that its own type stripping is experimental: it loaded ci.ts with it already. */
const withoutTypes = (text: string): string => {
  const { emitWarning } = process
  process.emitWarning = () => {}
  try { return stripTypeScriptTypes(text) } finally { process.emitWarning = emitWarning }
}

/** A module's functions by their source, its exports, and what each binding is. */
export interface Module { readonly functions: Map<string, NodePath>; readonly program: Scope; readonly path: string }

/** The project's own code, read as text: ci.ts and the files it imports. */
export const projectModules = () => {
  const modules = new Map<string, Module | undefined>()
  let babel: typeof import("@babel/parser") & { traverse: typeof import("@babel/traverse").default } | undefined
  const load = (path: string): Module | undefined => {
    if (modules.has(path)) return modules.get(path)
    modules.set(path, undefined)
    // No ci.ts: `ci` made the workflow from package.json.
    if (!existsSync(path)) return undefined
    // Loaded here: most of its cost is for a run that has a step to reuse.
    const require = createRequire(import.meta.url)
    babel ??= { ...require("@babel/parser"), traverse: require("@babel/traverse").default }
    const text = readFileSync(path, "utf8")
    // As Node runs it, so a function's source is its toString().
    const code = /\.[mc]?tsx?$/.test(path) ? withoutTypes(text) : text
    const functions = new Map<string, NodePath>()
    let program: Scope | undefined
    babel!.traverse(babel!.parse(code, { sourceType: "unambiguous" }), {
      Program(node) { program = node.scope },
      Function(node) { functions.set(code.slice(node.node.start!, node.node.end!), node) },
    })
    const module = { functions, program: program!, path }
    modules.set(path, module)
    return module
  }
  const local = (from: string, specifier: string): Module | undefined => {
    const found = projectFile(from, specifier)
    return found ? load(found) : undefined
  }
  const files = (module: Module | undefined, all = new Set<Module>()): Set<Module> => {
    if (!module || all.has(module)) return all
    all.add(module)
    for (const statement of (module.program.path as NodePath<Program>).get("body"))
      if ((statement.isImportDeclaration() || statement.isExportNamedDeclaration() || statement.isExportAllDeclaration()) && statement.node.source) files(local(module.path, statement.node.source.value), all)
    return all
  }
  return { load, local, files }
}

/** For a step's source, why it can't be reused: a variable it uses, itself or through the project's functions it calls, that a function changes. */
export const changedVariables = (entry: string): ((source: string) => string | undefined) => {
  const { load, local, files } = projectModules()
  /** Whether a function inside the binding's own scope changes it, so when it does depends on what has run. */
  const changed = (binding: Binding): boolean => {
    const later = (node: NodePath) => {
      let inside = node.getFunctionParent()
      // `list.forEach(x => all.push(x))` runs where it is written.
      while (inside?.key !== undefined && inside.listKey === "arguments" && inside.parentPath?.isCallExpression()) {
        const callee = inside.parentPath.get("callee") as NodePath
        if (!callee.isMemberExpression() || !iterates.has((callee.node.property as { name?: string }).name ?? "")) break
        inside = inside.getFunctionParent()
      }
      return inside !== null && inside !== binding.scope.path && inside !== binding.path.getFunctionParent()
    }
    if (binding.constantViolations.some(later)) return true
    return binding.referencePaths.some(reference => {
      let top = reference as NodePath
      while (top.parentPath?.isMemberExpression() && top.key === "object") top = top.parentPath
      if (top === reference || !later(reference)) return false
      const parent = top.parentPath
      return !!parent && ((parent.isAssignmentExpression() && top.key === "left") || parent.isUpdateExpression() || (parent.isUnaryExpression() && parent.node.operator === "delete") ||
        (parent.isCallExpression() && top.key === "callee" && top.isMemberExpression() && changes.has((top.node.property as { name?: string }).name ?? "")))
    })
  }
  const uses = (module: Module, body: NodePath, seen: Set<unknown>): string | undefined => {
    let found: string | undefined
    const visit = (at: NodePath) => {
      if (found !== undefined || !at.isIdentifier()) return
      const binding = at.scope.getBinding(at.node.name)
      if (!binding || seen.has(binding) || binding.path === body || binding.path.findParent(parent => parent === body)) return
      seen.add(binding)
      if (changed(binding)) { found = at.node.name; return }
      found = follow(module, binding, seen)
    }
    body.traverse({ Identifier: visit })
    return found
  }
  /** What a function, or a value the step uses, uses in turn. */
  const follow = (module: Module, binding: Binding, seen: Set<unknown>): string | undefined => {
    const { path } = binding, from = path.parentPath
    if (binding.kind === "module" && from?.isImportDeclaration()) {
      const other = local(module.path, from.node.source.value)
      if (!other) return undefined
      if (path.isImportSpecifier()) return exported(other, (path.node.imported as { name?: string }).name ?? "", seen)
      if (path.isImportDefaultSpecifier()) return exported(other, "default", seen)
      for (const name of Object.keys(other.program.bindings)) { const found = exported(other, name, seen); if (found !== undefined) return found }
      return undefined
    }
    return binding.kind === "param" ? undefined : uses(module, path, seen)
  }
  const exported = (module: Module, name: string, seen: Set<unknown>): string | undefined => {
    let target = name, again: { module: Module; name: string } | undefined, value: NodePath | undefined
    for (const statement of (module.program.path as NodePath<Program>).get("body")) {
      if (statement.isExportDefaultDeclaration() && name === "default") value = statement
      if (!statement.isExportNamedDeclaration()) continue
      for (const item of statement.get("specifiers")) {
        if (!item.isExportSpecifier() || (item.node.exported as { name?: string }).name !== name) continue
        target = (item.node.local as { name: string }).name
        const source = statement.node.source && local(module.path, statement.node.source.value)
        if (source) again = { module: source, name: target }
      }
    }
    if (again) return exported(again.module, again.name, seen)
    if (value) return uses(module, value, seen)
    const binding = module.program.getBinding(target)
    if (!binding || seen.has(binding)) return undefined
    seen.add(binding)
    return changed(binding) ? target : follow(module, binding, seen)
  }
  const answers = new Map<string, string | undefined>()
  return source => {
    if (answers.has(source)) return answers.get(source)
    let answer: string | undefined
    try {
      for (const module of files(load(resolve(entry)))) {
        const body = module.functions.get(source), name = body && uses(module, body, new Set())
        if (name !== undefined) answer ??= `it uses '${name}', which ci.ts changes while it runs. Return the value from a step instead`
      }
    } catch (error) { answer = `which variables ci.ts changes isn't known: ${error instanceof Error ? error.message : String(error)}` }
    answers.set(source, answer)
    return answer
  }
}
