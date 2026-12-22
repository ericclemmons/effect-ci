// Types and lint in one pass: Oxlint with TypeScript's own errors and every Effect rule (oxlint.config.ts).
// Violations that were there when the rules went on are counted per file and rule in lint-baseline/,
// one JSON file per package:
//
//   node scripts/lint.ts          fails where a file has more of a rule than its baseline; writes nothing
//                                 (until `strict` below is on, it only warns where the rule has known violations)
//   node scripts/lint.ts --lower  you cleaned files up: lowers their counts, never raises one
//   node scripts/lint.ts --move   you moved, split or renamed files: counts may move, no rule's total may grow
//
// A pull request never has to touch lint-baseline/, so it can't conflict there: the host's merge queue
// merges whole files, not lines (apps/effect-ci/src/rebase.ts).
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

interface Diagnostic {
  readonly message: string
  readonly help?: string
  readonly code: string
  readonly filename: string
  readonly url?: string
  readonly labels: ReadonlyArray<{ readonly span: { readonly line: number; readonly column: number } }>
}
type Counts = Record<string, Record<string, number>>

const directory = "lint-baseline"
// Off while the pull requests that were open when the rules went on land: more violations of a rule that
// already has some are a warning. Types, and a rule nothing breaks, fail either way. The pull request that
// turns it on writes the baseline anew.
const strict = false
const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const result = spawnSync("node_modules/.bin/oxlint", ["--type-check", "--format", "json", "--report-unused-disable-directives-severity", "error", "."],
  { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 })
// Exit 1 only means it found violations. A configuration or type-checker failure prints no JSON.
if (result.error || !result.stdout.startsWith("{")) fail(`Oxlint could not run: ${result.error?.message ?? result.stdout + result.stderr}`)
const { diagnostics } = JSON.parse(result.stdout) as { readonly diagnostics: ReadonlyArray<Diagnostic> }

const ruleOf = (diagnostic: Diagnostic) => (diagnostic.code ?? "oxlint").replace(/^(?:effecttsgo|effect-ci)\((.*)\)$/, "$1")
const found: Counts = {}
for (const diagnostic of diagnostics) {
  const rules = found[diagnostic.filename] ??= {}
  rules[ruleOf(diagnostic)] = (rules[ruleOf(diagnostic)] ?? 0) + 1
}

/** `packages/ci/src/index.ts` → `packages-ci.json`; the examples share a file, and so does everything outside a package. */
const baselineFile = (file: string) => {
  const [root, name, ...rest] = file.split("/")
  return `${root === "examples" ? root : ["packages", "apps", "test"].includes(root!) && rest.length ? `${root}-${name}` : "root"}.json`
}
const sorted = <A>(record: Record<string, A>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a < b ? -1 : 1))
const write = (counts: Counts) => {
  const files: Record<string, Counts> = {}
  for (const [file, rules] of Object.entries(sorted(counts))) (files[baselineFile(file)] ??= {})[file] = sorted(rules)
  mkdirSync(directory, { recursive: true })
  for (const name of readdirSync(directory)) if (!files[name]) rmSync(join(directory, name))
  for (const [name, entries] of Object.entries(files)) writeFileSync(join(directory, name), `${JSON.stringify(entries, null, 1)}\n`)
}
const total = (counts: Counts, rule?: string) => Object.values(counts)
  .reduce((sum, rules) => sum + (rule === undefined ? Object.values(rules).reduce((a, b) => a + b, 0) : rules[rule] ?? 0), 0)

// An exception is written where it applies, with its reason.
const unexplained = spawnSync("git", ["grep", "-nE", "(oxlint|eslint)-disable.*(effecttsgo|effect-ci)/|(oxlint|eslint)-disable(-next-line|-line)? *(\\*/)?$", "--", "*.ts", "*.tsx", "*.js", "*.mjs"], { encoding: "utf8" })
  .stdout.split("\n").filter(line => line && !/-- \S/.test(line))
if (unexplained.length) fail(`An exception needs its reason: \`// oxlint-disable-next-line <rule> -- <why>\`\n${unexplained.join("\n")}`)

if (!existsSync(directory)) {
  write(found)
  console.log(`Wrote ${directory}/: ${total(found)} violations`)
  process.exit(0)
}

const baseline: Counts = Object.assign({}, ...readdirSync(directory).map(name => JSON.parse(readFileSync(join(directory, name), "utf8"))))
const over = Object.entries(found).flatMap(([file, rules]) => Object.entries(rules)
  .filter(([rule, count]) => count > (baseline[file]?.[rule] ?? 0)).map(([rule, count]) => ({ file, rule, count })))

if (process.argv.includes("--move")) {
  const grew = [...new Set(over.map(({ rule }) => rule))].filter(rule => total(found, rule) > total(baseline, rule))
  if (grew.length) fail(`Not only moved: more violations than before of ${grew.join(", ")}`)
  write(found)
  console.log(`Moved: ${total(found)} violations (was ${total(baseline)})`)
  process.exit(0)
}

const failing = strict ? over : over.filter(({ rule }) => rule.startsWith("typescript(") || total(baseline, rule) === 0)
if (over.length > failing.length) console.warn(`Warning: ${over.length - failing.length} counts are above ${directory}/; allowed until \`strict\` is on (scripts/lint.ts)`)

if (failing.length) {
  for (const { file, rule, count } of failing) {
    const allowed = baseline[file]?.[rule] ?? 0
    console.error(`${file}: ${count - allowed} new ${rule}${allowed ? ` (${allowed} already there)` : ""}`)
    const here = diagnostics.filter(diagnostic => diagnostic.filename === file && ruleOf(diagnostic) === rule)
    for (const { labels, message, help } of here.slice(0, 10)) console.error(`  ${file}:${labels[0]?.span.line ?? 1}:${labels[0]?.span.column ?? 1} ${message.split("\n")[0]}${rule === "typescript(tsconfig-error)" && help ? `: ${help}` : ""}`)
    if (here.length > 10) console.error(`  … ${here.length - 10} more`)
  }
  fail(`\nNew code type-checks and follows every Effect rule. If you only moved code between files: node scripts/lint.ts --move`)
}

const better = Math.max(0, total(baseline) - total(found))
if (process.argv.includes("--lower")) write(found)
console.log(`Types and lint passed: ${total(found)} known violations left${better === 0 ? "" : process.argv.includes("--lower")
  ? `, ${better} fewer: commit ${directory}/` : `, ${better} fewer than ${directory}/ allows (node scripts/lint.ts --lower)`}`)
