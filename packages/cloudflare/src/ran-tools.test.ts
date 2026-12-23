import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { projectNodeHome } from "@effect-ci/ci/project-node"
import { summaryOf, summaryText } from "./check-reads.ts"
import { ranTools } from "./ran-tools.ts"

test("a pass records the exact versions it ran with: the project's own Node.js and pnpm before the host's", () => {
  const system = mkdtempSync(join(tmpdir(), "effect-ci-tools-")), root = join(system, "checkout")
  const write = (path: string, text: string) => { mkdirSync(dirname(join(system, path)), { recursive: true }); writeFileSync(join(system, path), text) }
  try {
    assert.deepEqual(ranTools(root, system), { node: process.versions.node })
    write("var/lib/dpkg/status", "Package: git\nStatus: install ok installed\nVersion: 1:2.47.3-0+deb13u1\n\nPackage: tar\nVersion: 1.35\n")
    for (const [name, version] of [["npm", "11.6.0"], ["pnpm", "12.8.1"]]) write(`usr/local/lib/node_modules/${name}/package.json`, JSON.stringify({ version }))
    assert.deepEqual(ranTools(root, system), { node: process.versions.node, npm: "11.6.0", pnpm: "12.8.1", git: "1:2.47.3-0+deb13u1" })
    write(`${projectNodeHome}/22.1.0/lib/node_modules/npm/package.json`, '{"version":"10.7.0"}')
    symlinkSync("22.1.0", join(system, projectNodeHome, "current"))
    write("checkout/node_modules/.modules.yaml", '{\n  "packageManager": "pnpm@11.0.0",\n}')
    const tools = ranTools(root, system)
    assert.deepEqual(tools, { node: "22.1.0", npm: "10.7.0", pnpm: "11.0.0", git: "1:2.47.3-0+deb13u1" })
    assert.deepEqual(summaryOf(summaryText({ unknown: "why", tools })), { unknown: "why", tools })
    assert.deepEqual(summaryOf(summaryText({ unknown: "why", tools: { node: "24.1.0", npm: "\u001b[2J", pnpm: "1".repeat(61) } }))?.tools, { node: "24.1.0" }, "a terminal prints them")
  } finally { rmSync(system, { recursive: true, force: true }) }
})
