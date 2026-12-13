import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

export const environments = ["GitHub Actions", "Effect CI (local)", "Effect CI on GitHub Actions", "Effect CI on Cloudflare"]

// Implementations to compare side by side. `headline` is the environment whose coverage the product is judged by.
export const products = [
  { id: "github", label: "GitHub Actions", headline: "GitHub Actions" },
  { id: "effect", label: "Effect CI", headline: "Effect CI on Cloudflare" },
]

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
export function compatibility(coverage, readmes, paths) {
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
  const listed = new Set(groups.flatMap(group => group.rows.map(row => row.recipe)))
  const extra = Object.entries(readmes)
    .map(([path, body]) => {
      const [, recipe] = path.match(/examples\/([^/]+)\/README\.md$/)
      const [, intro] = body.split(/\n\s*\n/)
      return { recipe, link: `./${recipe}`, title: body.match(/^# (.+)/m)?.[1] ?? recipe,
        description: intro?.replace(/\s+/g, " "), cells: environments.map(() => true) }
    })
    .filter(row => !listed.has(row.recipe) && runnable(row.recipe))
    .sort((a, b) => a.recipe.localeCompare(b.recipe))
  if (extra.length) {
    const run = groups.find(group => group.title === "Run and test")
    if (run) run.rows.push(...extra)
    else groups.push({ title: "Run and test", rows: extra })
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
