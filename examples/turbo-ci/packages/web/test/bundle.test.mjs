import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("the bundle has the catalog of core in it", () =>
  assert.match(readFileSync(new URL("../dist/app.js", import.meta.url), "utf8"), /Tote bag/))
