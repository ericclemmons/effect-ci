import assert from "node:assert/strict"
import test from "node:test"
import { nodeTooOld } from "./node-version.ts"

test("Node.js 22.19 and newer run; an older one is told in one line what it needs", () => {
  assert.equal(nodeTooOld("22.19.0"), undefined)
  assert.equal(nodeTooOld("22.20.0"), undefined)
  assert.equal(nodeTooOld("24.0.0"), undefined)
  assert.equal(nodeTooOld("26.15.1"), undefined)
  for (const version of ["22.18.0", "22.17.1", "22.1.0", "20.19.5"]) {
    const said = nodeTooOld(version)!
    assert.equal(said.split("\n").length, 1)
    assert.match(said, new RegExp(`needs Node\\.js 22\\.19 or newer; this is Node\\.js ${version.replaceAll(".", "\\.")}`))
    assert.match(said, /actions\/setup-node@v7/)
  }
})
