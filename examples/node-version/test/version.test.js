import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("runs on the Node.js version in .node-version", () => {
  const declared = readFileSync(new URL("../.node-version", import.meta.url), "utf8").trim()
  assert.equal(process.version, `v${declared}`)
})
