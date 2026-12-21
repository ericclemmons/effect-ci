import { spawn } from "node:child_process"
import { once } from "node:events"
import { availableParallelism } from "node:os"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

// Match the workspace's package and example checks. Astro's build owns docs;
// nested overlay/scaffold projects are checked in their destination repositories.
const projects = [".agents/tsconfig.json"]
for (const directory of ["packages", "apps", "test/apps", "examples", "apps/effect-ci/verification"]) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const project = join(directory, entry.name, "tsconfig.json")
    if (project === "apps/docs/tsconfig.json" || project === "examples/vite-react-cloudflare/tsconfig.json") continue
    if (existsSync(project)) projects.push(project)
  }
}

const plugins = JSON.parse(readFileSync("tsconfig.json", "utf8")).compilerOptions.plugins
// Projects at once: each tsc is mostly one thread, and the check runs on a few vCPUs.
// At most 4: a Container may report its host's CPUs, not its own, and each tsc takes ~0.5–1 GiB.
const concurrency = Math.max(1, Number(process.env.EFFECT_VALIDATION_CONCURRENCY ?? Math.min(4, availableParallelism())))
const check = async (project: string) => {
  // Copy-out examples have standalone tsconfigs. Apply the same lint policy
  // without making their configs depend on this repository's directory layout.
  const directory = mkdtempSync(join(dirname(project), ".effect-validation-"))
  try {
    writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
      extends: resolve(project), compilerOptions: { plugins },
    }))
    const child = spawn(process.execPath, ["node_modules/effect-typescript/bin/tsc", "-p", directory, "--noEmit", "--pretty", "false"], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", chunk => { output += chunk })
    child.stderr.on("data", chunk => { output += chunk })
    const [status] = await once(child, "close") as [number | null]
    // One project's output at a time, under its name, as when the projects ran in turn.
    process.stdout.write(`Effect validation: ${project}\n${output}`)
    return status === 0
  } finally { rmSync(directory, { recursive: true, force: true }) }
}
const queue = [...projects].sort()
const results = await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
  let ok = true
  for (let project = queue.shift(); project; project = queue.shift()) if (!(await check(project))) ok = false
  return ok
}))
if (results.includes(false)) process.exitCode = 1
else console.log(`Effect validation passed: ${projects.length} projects`)
