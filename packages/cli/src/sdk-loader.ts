// Resolve authored workflows against the CLI runtime's own SDK copy.
import { readFileSync } from "node:fs"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { fileURLToPath } from "node:url"

const runtime = new URL("../", import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Use one SDK/Effect instance even when the checked-out project hasn't
    // installed the SDK (or has a different version installed). The SDK is
    // `@effect-ci-testbed/ci` in this workspace and `effect-ci` on npm.
    if (specifier === "effect" || specifier.startsWith("effect/")) {
      return nextResolve(specifier, { ...context, parentURL: import.meta.url })
    }
    const sdk = /^(@effect-ci-testbed\/ci|effect-ci)(\/.*)?$/.exec(specifier)
    if (sdk) {
      const runtimeContext = { ...context, parentURL: import.meta.url }
      try { return nextResolve(specifier, runtimeContext) }
      catch (error) {
        const other = (sdk[1] === "effect-ci" ? "@effect-ci-testbed/ci" : "effect-ci") + (sdk[2] ?? "")
        try { return nextResolve(other, runtimeContext) } catch { throw error }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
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

