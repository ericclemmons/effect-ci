import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("tutorial edits retain normal recipe matrix coverage", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/e2e.yml", import.meta.url), "utf8")
  // A release no longer starts it (examples.yml runs two examples then); by hand it runs every example.
  for (const trigger of ["pull_request", "workflow_dispatch"]) {
    const section = workflow.split(`  ${trigger}:\n`)[1].split(/\n(?:  \w|\w)/)[0]
    assert.doesNotMatch(section, /paths-ignore/)
    assert.doesNotMatch(section, /branches-ignore/)
  }
})
