#!/usr/bin/env node
// Re-runnable codemod for the public API cleanup: drops the "-testbed" scope and
// renames camelCase public functions. Idempotent; run from the repository root:
//   node scripts/codemods/public-api-cleanup.mjs
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"

const self = "scripts/codemods/public-api-cleanup.mjs"
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0")
  // Signed release evidence names the repository as it was then; rewriting it breaks the signatures.
  .filter(file => file && file !== self && file !== "pnpm-lock.yaml" && !file.startsWith("examples/release-flywheel/proof/"))

/** [pattern, replacement] pairs applied in order. */
const replacements = [
  // D. Scope and repository names.
  [/^(\s*"name":\s*)"effect-ci-testbed"/m, "$1\"effect-ci-monorepo\""],
  [/@effect-ci-testbed\\?\//g, m => m.replace("-testbed", "")],
  [/ericclemmons([/-])effect-ci-testbed/g, "ericclemmons$1effect-ci"],
  [/selected-testbed /g, "selected "],
  [/effect-ci-testbed/g, "effect-ci"],
  // A. Casing: camelCase for functions and values.
  [/\bCI\.Secret\b/g, "CI.secret"],
  [/\bCI\.Image\b/g, "CI.image"],
  [/\bToolchain\.(Node|Mise|Turbo)\b/g, (_, name) => `Toolchain.${name.toLowerCase()}`],
  [/\bCI\.force\b/g, "CI.forced"],
  // Escaped in regular expressions.
  [/CI\\\.(Secret|Image)\b/g, (_, name) => `CI\\.${name.toLowerCase()}`],
  [/#symbol=(Secret|Image)\b/g, (_, name) => `#symbol=${name.toLowerCase()}`],
]

// C. Runtime internals moved from the public `CI` namespace to `/internal`.
const internal = ["encodeCommandDiagnostics", "decodeCommandDiagnostics", "boundedCommandOutput", "commandDiagnosticLimit",
  "TraceBinary", "VitePlusAvailable", "approvalRequestMarker", "approvalEnvironmentName", "packageCacheEnvironment",
  "imageName", "ImageRequiredError", "planRerun", "formatPlan", "formatCondition", "matchesCondition",
  "makeRuntimeObservers", "isAction", "WorkflowPlanError", "CommandCheckpointError", "CommandExecutionError"]
const internalName = new RegExp(`\\b(${internal.join("|")})\\b`)
const sdk = String.raw`(@effect-ci/ci|effect-ci|\./index\.ts)`
const internalSpecifier = (specifier) => specifier === "./index.ts" ? "./internal.ts" : `${specifier}/internal`
const moveInternals = (text) => {
  // `import * as CI from "@effect-ci/ci"` + `CI.planRerun` -> `CIInternal.planRerun`
  // Also matches indented imports inside code strings that tests bundle.
  for (const [line, indent, alias, quote, specifier, semi] of [...text.matchAll(new RegExp(String.raw`^([ \t]*)import \* as (\w+) from (["'])${sdk}\3(;?)\n`, "gm"))]) {
    const usage = new RegExp(String.raw`\b${alias}\.(${internal.join("|")})\b`, "g")
    if (!usage.test(text)) continue
    text = text.replace(usage, (_, name) => `${alias}Internal.${name}`)
    const extra = `${indent}import * as ${alias}Internal from ${quote}${internalSpecifier(specifier)}${quote}${semi}\n`
    if (!text.includes(extra)) text = text.replace(line, line + extra)
  }
  // Named imports: move internal names to a `/internal` import.
  return text.replace(new RegExp(String.raw`^import (type )?\{([^}]*)\} from "${sdk}"(;?)\n`, "gm"), (line, typeOnly, names, specifier, semi) => {
    const parts = names.split(",").map(part => part.trim()).filter(Boolean)
    const moved = parts.filter(part => internalName.test(part.replace(/^type\s+/, "").split(/\s+as\s+/)[0]))
    if (moved.length === 0) return line
    const kept = parts.filter(part => !moved.includes(part))
    const kind = typeOnly ?? ""
    return (kept.length ? `import ${kind}{ ${kept.join(", ")} } from "${specifier}"${semi}\n` : "") +
      `import ${kind}{ ${moved.join(", ")} } from "${internalSpecifier(specifier)}"${semi}\n`
  })
}

let changed = 0
for (const file of files) {
  let text
  try { text = readFileSync(file) } catch { continue }
  if (text.includes(0)) continue // binary
  const before = text.toString("utf8")
  let after = before
  for (const [pattern, replacement] of replacements) {
    if (pattern.source.startsWith("^(\\s*\"name\"") && file !== "package.json") continue
    after = after.replace(pattern, replacement)
  }
  if (/\.(ts|tsx|mts|mjs|js)$/.test(file) && !/^packages\/ci\/src\/(index|internal)\.ts$/.test(file)) after = moveInternals(after)
  if (after !== before) {
    writeFileSync(file, after)
    changed++
  }
}
console.log(`public-api-cleanup: rewrote ${changed} files`)
