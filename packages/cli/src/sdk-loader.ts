// Resolve authored workflows against the CLI runtime's own SDK copy.
import { readFileSync } from "node:fs"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { fileURLToPath } from "node:url"
import { codeLoaded, watchedModules } from "./workflow-code.ts"

const runtime = new URL("../", import.meta.url).href

/** ci.ts and what it imports, except the SDK and Effect: these get the `fs` and `child_process` of workflow-code.ts. */
const workflowCode = new Set<string>()
export const followWorkflowCode = (entry: string): void => { workflowCode.add(entry) }
const watchedSymbol = Symbol.for("effect-ci.workflow-code")
Object.assign(globalThis, { [watchedSymbol]: watchedModules })
/** The SDK's folder, when ci.ts imports it by path. */
let sdkFolder: string | undefined
export const isSdk = (url: string) => {
  // Published, the SDK is in this package.
  try { sdkFolder ??= new URL("./", import.meta.resolve("@effect-ci/ci")).href } catch { sdkFolder = runtime }
  return url.startsWith(sdkFolder) || url.startsWith(runtime)
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Use one SDK/Effect instance even when the checked-out project hasn't
    // installed the SDK (or has a different version installed). The SDK is
    // `@effect-ci/ci` in this workspace and `effect-ci` on npm.
    if (specifier === "effect" || specifier.startsWith("effect/")) {
      return nextResolve(specifier, { ...context, parentURL: import.meta.url })
    }
    const sdk = /^(@effect-ci\/ci|effect-ci)(\/.*)?$/.exec(specifier)
    if (sdk) {
      const runtimeContext = { ...context, parentURL: import.meta.url }
      try { return nextResolve(specifier, runtimeContext) }
      catch (error) {
        const other = (sdk[1] === "effect-ci" ? "@effect-ci/ci" : "effect-ci") + (sdk[2] ?? "")
        try { return nextResolve(other, runtimeContext) } catch { throw error }
      }
    }
    if (context.parentURL === undefined || !workflowCode.has(context.parentURL)) return nextResolve(specifier, context)
    const watched = /^(?:node:)?(fs|fs\/promises|child_process)$/.exec(specifier)?.[1]
    if (watched) return { url: `effect-ci-code:${watched}`, format: context.conditions.includes("require") ? "commonjs" : "module", shortCircuit: true }
    const found = nextResolve(specifier, context)
    if (found.url.startsWith("file:") && !isSdk(found.url)) {
      workflowCode.add(found.url)
      // Loaded by name (require, a computed import): the import statements of ci.ts and its files say the rest.
      if (!found.url.includes("/node_modules/")) codeLoaded(fileURLToPath(found.url))
    }
    return found
  },
  load(url, context, nextLoad) {
    if (url.startsWith("effect-ci-code:")) {
      const name = url.slice("effect-ci-code:".length), module = `globalThis[Symbol.for("effect-ci.workflow-code")][${JSON.stringify(name)}]`
      return { format: context.format ?? "module", shortCircuit: true, source: context.format === "commonjs" ? `module.exports = ${module}`
        : `const module = ${module}; export default module; export const { ${Object.keys(watchedModules[name]!).filter(key => key !== "default").join(", ")} } = module` }
    }
    // pnpm deploy materializes our private workspace packages under node_modules.
    // Node's default TS loader refuses that location. Only the pinned runtime's
    // own package sources use this hook; ordinary project loading is unchanged.
    if (url.startsWith(runtime) && url.includes("/node_modules/") && url.endsWith(".ts")) {
      return { format: "module", shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "strip", sourceUrl: url }) }
    }
    return nextLoad(url, context)
  },
})

