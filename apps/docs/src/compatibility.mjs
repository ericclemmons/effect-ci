import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

export const environments = ["GitHub Actions", "Effect CI (local)", "Effect CI on GitHub Actions", "Effect CI on Cloudflare"]

export const products = [
  { id: "github", label: "GitHub Actions" },
  { id: "effect", label: "Effect CI" },
]

// Keys include the guide fragment: several tasks can share one workflow.
const comparisons = {
  "system-package#use-the-tool": ["Pipe convert into grep in a run step.", "Pass the same pipeline to workspace.exec.", "actions.ts"],
  "zero-config#start-with-your-package-scripts": ["List each npm script in a run step.", "Leave ci.ts empty to discover package.json scripts."],
  "node-npm": ["Run npm ci, lint, test and build in one job.", "Name each command with CI.step and reuse the installed workspace."],
  "node-pnpm": ["Set up pnpm and install with a frozen lockfile.", "Run the frozen install with the runner’s pnpm, then lint, test and build."],
  "matrix": ["Define locale and currency axes in strategy.matrix.", "Map each pair to an action and run them together with CI.all."],
  "portable-artifacts": ["Upload dist and download it in the next job.", "Return CI.Artifact.publish from the build and restore it in the consumer."],
  "node-version": ["Point setup-node at .node-version.", "Resolve the project version with CI.Toolchain.node."],
  "package-manager-cache": ["Enable the npm cache in setup-node.", "Point npm’s download cache at .effect-ci/cache/npm."],
  "test-splitting": ["Run one matrix job per test shard.", "Run shards with CI.all, then verify their reports."],
  "conditional-deploy": ["Check the event and ref with a job-level if.", "Combine event and ref conditions with CI.when around the simulated deploy."],
  "optional-checks": ["Set continue-on-error for formatting.", "Wrap format in CI.optional and keep lint required."],
  "execution-policy": ["Loop in Bash for up to three attempts.", "Set the action’s retry limit to two."],
  "ordered-deploy": ["Put the backend dry run before the frontend step.", "Have the frontend action request the backend result first."],
  "hitl-deploy": ["Require a reviewer on the production environment.", "Request CI.Approval after the build, before the simulated deploy."],
}

export function features(coverage, paths) {
  const catalog = new Map(compatibility(coverage, paths).flatMap(group =>
    group.rows.map(row => [row.link.slice(2), { title: group.title, row }])))
  const groups = new Map()
  for (const [key, [github, effect, firstFile]] of Object.entries(comparisons)) {
    const entry = catalog.get(key)
    if (!entry) throw new Error(`Missing feature in COVERAGE.md: ${key}`)
    const { title, row } = entry
    const files = implementationFiles(row.recipe, paths)
    const [onGitHub, ...effectHosts] = row.cells
    if (!files.github.length || !files.effect.includes(".agents/ci.ts") || !onGitHub || !effectHosts.some(Boolean))
      throw new Error(`${key} needs both GitHub Actions and Effect CI workflows`)
    if (firstFile) files.effect.sort((a, b) => Number(b.endsWith(`/${firstFile}`)) - Number(a.endsWith(`/${firstFile}`)))
    if (!groups.has(title)) groups.set(title, { title, rows: [] })
    groups.get(title).rows.push({ ...row, files, answers: { github, effect } })
  }
  return [...groups.values()]
}

const effectOrder = ["ci.ts", "actions.ts"]
const sourceDirs = [".github/workflows", ".agents", ".agents/ci"]

// Workflow sources under examples/, relative to the repository root.
export function exampleFiles(root) {
  return readdirSync(join(root, "examples"), { withFileTypes: true }).filter(entry => entry.isDirectory())
    .flatMap(entry => [...sourceDirs.flatMap(dir => {
      const path = join(root, "examples", entry.name, dir)
      return existsSync(path) ? readdirSync(path).filter(file => /\.(ya?ml|ts)$/.test(file)).map(file => `${dir}/${file}`) : []
    }), ...existsSync(join(root, "examples", entry.name, "src/workflow.ts")) ? ["src/workflow.ts"] : []]
      .map(file => `examples/${entry.name}/${file}`))
}

// Source files that implement a recipe for each product, in reading order, from paths relative to examples/<recipe>/.
export function implementationFiles(recipe, paths) {
  const prefix = `examples/${recipe}/`
  const own = paths.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length))
  const rank = name => (effectOrder.indexOf(name) + 1 || effectOrder.length + 1)
  return {
    github: own.filter(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) && path !== ".github/workflows/effect-on-github.yml"),
    effect: own.filter(path => /^\.agents\/(?:ci\/)?[^/]+\.ts$/.test(path) || path === "src/workflow.ts")
      .sort((a, b) => rank(a.split("/").at(-1)) - rank(b.split("/").at(-1)) || a.localeCompare(b)),
  }
}

// Reuse the maintained coverage catalog's ordering and applicability, never its manual colors.
// A row exists only for a recipe with a GitHub Actions or Effect CI example (`paths`, from exampleFiles).
export function compatibility(coverage, paths) {
  const runnable = recipe => {
    const files = recipe ? implementationFiles(recipe, paths) : { github: [], effect: [] }
    return files.github.length + files.effect.length > 0
  }
  const groups = []
  let group
  for (const line of coverage.split("\n")) {
    if (line.startsWith("### ")) {
      group = { title: line.slice(4), rows: [] }
      groups.push(group)
    }
    if (!group || !line.startsWith("| ") || /^\| (Recipe|---)/.test(line)) continue
    const [feature, description, ...cells] = line.split("|").slice(1, -1).map(cell => cell.trim())
    const link = feature.match(/\[([^\]]+)\]\(([^)]+)\)/)
    const [, title, target] = link ?? []
    const recipe = target?.match(/^\.\/([^/#)]+)/)?.[1]
    const row = { title: title ?? feature, description, recipe, link: target, cells: cells.map(cell => cell !== "—") }
    if (!runnable(recipe)) throw new Error(`examples/COVERAGE.md: "${row.title}" links no GitHub Actions or Effect CI example under examples/`)
    if (!description || cells.length !== environments.length || cells.some(cell => !cell))
      throw new Error(`examples/COVERAGE.md: "${row.title}" needs a description and ${environments.length} environment cells`)
    if (!row.cells.some(Boolean)) throw new Error(`examples/COVERAGE.md: "${row.title}" has no applicable environment`)
    group.rows.push(row)
  }
  return groups
}

export function checkNames(recipe, environment) {
  if (!recipe) return []
  if (environment === "GitHub Actions") return [recipe.startsWith("oidc-") ? `${recipe} / github / live deployment` : `${recipe} / github`]
  if (environment === "Effect CI (local)") return [`${recipe} / local / execute`, `${recipe} / Cloudflare local runtime`]
  if (environment === "Effect CI on GitHub Actions") return [`${recipe} / effect-on-github / execute`]
  return [`Cloudflare / ${recipe}`]
}

// The GitHub App that writes each environment's checks.
export function checkApp(environment) {
  if (environment === "Effect CI on Cloudflare") return "effect-ci"
  return "github-actions"
}
