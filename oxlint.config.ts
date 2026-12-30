import * as presets from "@effect/tsgo/oxlint-presets"
import { defineConfig, type OxlintConfig } from "oxlint"

// Every rule Effect ships, as an error. The presets only warn, and `strict` leaves out the rules that
// are off by default (asyncFunction, globalJson, processEnv …), so this reads the names and sets the level.
const effect = Object.values(presets).flatMap(preset => "rules" in preset ? Object.keys(preset.rules) : [])

// The only rules that are off. Each needs a reason here.
const off = {
  // Eric, 2026-12-21: any Effect module is allowed, also unstable and experimental ones. Effect stays pinned.
  "effecttsgo/unstable-api-usage": "off",
  "effecttsgo/experimental-api-usage": "off",
  // The same decision: our API may expose their types.
  "effecttsgo/api-stability-leak": "off",
  // Eric, 2026-12-21: style that Effect's own source doesn't follow.
  "effecttsgo/strict-boolean-expressions": "off",
  "effecttsgo/prefer-effect-array": "off",
  "effecttsgo/prefer-effect-string": "off",
  "effecttsgo/prefer-effect-record": "off",
  "effecttsgo/missing-pipeable-signature": "off",
  // An error class is told apart by its `_tag`; Effect's own aren't branded either.
  "effecttsgo/schema-class-missing-brand": "off",
} as const

const rules = {
  ...Object.fromEntries(effect.map(rule => [rule, "error"] as const)),
  // Shipped, but in no preset.
  "effecttsgo/prefer-schema-over-json": "error",
  // `throw` and `try` outside an Effect: no Effect rule covers these.
  "effect-ci/no-throw": "error",
  "effect-ci/no-try": "error",
  ...off,
} as const

// Oxlint's own rules, for mistakes no Effect rule covers. Tests follow them too.
const mistakes: OxlintConfig["rules"] = {
  // `test()` returns a promise nobody waits for; an assertion's must be awaited.
  "typescript/no-floating-promises": ["error", { allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["test", "it", "describe", "suite", "default"] }] }],
  // A promise returned from inside `try` without `await` skips its `catch`.
  "typescript/return-await": ["error", "error-handling-correctness-only"],
  "typescript/no-extra-non-null-assertion": "error",
  "eslint/no-dupe-keys": "error",
  "eslint/no-unused-vars": ["error", { args: "none", ignoreRestSiblings: true, varsIgnorePattern: "^_" }],
  "eslint/no-unsafe-optional-chaining": "error",
}

export default defineConfig({
  options: { typeAware: true },
  plugins: ["effecttsgo", "typescript", "eslint"],
  jsPlugins: ["./scripts/lint/no-throw.js"],
  categories: { correctness: "off" },
  rules: { ...rules, ...mistakes },
  overrides: [{
    // Eric, 2026-12-21: tests keep only their type check until the packages and the host are clean.
    files: ["**/*.{test,oracle,spec,e2e,fixture}.*", "**/*.test-support.ts", "**/{test,tests,fixtures,models,verification}/**"],
    rules: Object.fromEntries(Object.keys(rules).map(rule => [rule, "off"])),
  }, {
    // Alchemy's domains say `new Landed({ … })`, in its docs and in what its verifier prints.
    files: ["apps/effect-ci/domain/**"],
    rules: { "effecttsgo/new-schema-class": "off" },
  }],
  ignorePatterns: [
    // Astro generates these files' types, so a fresh checkout doesn't have them.
    "apps/docs/src/**",
    // A starter that people copy; it isn't in the workspace, so its dependencies aren't installed.
    "examples/vite-react-cloudflare/**",
  ],
})
