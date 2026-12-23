import assert from "node:assert/strict"
import test from "node:test"
import { nodeTooOld } from "./node-version.ts"

test("Node.js 24 and newer run; an older one is told in one line what it needs", () => {
  assert.equal(nodeTooOld("24.0.0"), undefined)
  assert.equal(nodeTooOld("26.15.1"), undefined)
  const said = nodeTooOld("22.20.0")!
  assert.equal(said.split("\n").length, 1)
  assert.match(said, /needs Node\.js 24 or newer; this is Node\.js 22\.20\.0/)
  assert.match(said, /actions\/setup-node@v7/)
})
