import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

// Match the workspace's package and example checks. Astro's build owns docs;
// nested overlay/scaffold projects are checked in their destination repositories.
const projects = [".cloudflare/ci/tsconfig.json"]
for (const directory of ["packages", "apps", "test/apps", "examples", "apps/effect-ci/verification"]) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const project = join(directory, entry.name, "tsconfig.json")
    if (project === "apps/docs/tsconfig.json" || project === "examples/vite-react-cloudflare/tsconfig.json") continue
    if (existsSync(project)) projects.push(project)
  }
}

let failed = false
const plugins = JSON.parse(readFileSync("tsconfig.json", "utf8")).compilerOptions.plugins
for (const project of projects.sort()) {
  console.log(`Effect validation: ${project}`)
  // Copy-out examples have standalone tsconfigs. Apply the same lint policy
  // without making their configs depend on this repository's directory layout.
  const directory = mkdtempSync(join(dirname(project), ".effect-validation-"))
  try {
    writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
      extends: resolve(project), compilerOptions: { plugins },
    }))
    const result = spawnSync(process.execPath, ["node_modules/effect-typescript/bin/tsc", "-p", directory, "--noEmit", "--pretty", "false"], {
      stdio: "inherit",
    })
    if (result.error) throw result.error
    if (result.status !== 0) failed = true
  } finally { rmSync(directory, { recursive: true, force: true }) }
}
if (failed) process.exitCode = 1
else console.log(`Effect validation passed: ${projects.length} projects`)
