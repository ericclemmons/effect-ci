// Preloaded by scripts/test.ts (`node --import`): with TEST_PART=<i>/<k>, a test file's
// `node:test` is ./node-test.ts, which keeps only every k-th top-level test, so k processes split
// one file's tests between them. Without TEST_PART it changes nothing.
import { registerHooks } from "node:module"

const shim = new URL("./node-test.ts", import.meta.url).href
if (process.env.TEST_PART) registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier === "node:test" || specifier === "test") && context.parentURL !== shim) return { url: shim, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
