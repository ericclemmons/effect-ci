import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** The examples named as arguments, or every one: `node scripts/check-example-plans.ts turborepo nx`. */
const examples = process.argv.length > 2 ? process.argv.slice(2) : readdirSync("examples", { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

const failures: Array<string> = []

// These are the recipes' documented default plans, not plans for the enclosing
// repository's push/ref. In native CI the checker itself runs inside effect-ci. They show
// a run on main, whatever branch this is.
const recipeEnvironment = { ...Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !name.startsWith("GITHUB_") && !name.startsWith("EFFECT_CI_"))), GITHUB_REF: "refs/heads/main" }

for (const example of examples) {
  const root = join("examples", example)
  const workflow = join(root, ".agents", "ci.ts")
  const readme = join(root, "README.md")

  try {
    readFileSync(workflow)
  } catch {
    continue
  }

  const markdown = readFileSync(readme, "utf8")
  const documented = markdown.match(/```mermaid\n([\s\S]*?)\n```/)?.[1]

  const result = spawnSync(
    process.execPath,
    ["packages/cli/src/effect-ci.ts", "--workflow", workflow, "plan", "--format=mermaid"],
    { encoding: "utf8", env: recipeEnvironment },
  )

  if (result.status !== 0) {
    failures.push(`${example}: plan failed\n${result.stderr.trim()}`)
    continue
  }

  // Diagrams are optional; every recipe must still produce a valid plan.
  if (documented && documented !== result.stdout.trim()) {
    failures.push(`${example}: README plan differs from generated plan`)
  }
}

if (failures.length > 0) {
  throw new Error(`Example plan documentation is stale:\n${failures.join("\n")}`)
}
