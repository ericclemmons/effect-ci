import assert from "node:assert/strict"
import test from "node:test"
import { files, shard, units } from "./test.ts"

test("every test file runs in exactly one shard, a split file's parts all of them", () => {
  const all = files()
  const weights = { [all[0]!]: [40, 10] as const, [all[1]!]: [9, 9] as const, [all[2]!]: [0.5, 0.2] as const }
  for (const count of [1, 3, 6, 7]) {
    const shards = shard(units(all, weights, () => 3), count)
    assert.equal(shards.length, count)
    const seen = shards.flat().map(unit => `${unit.file}#${unit.part ?? "whole"}`)
    assert.equal(new Set(seen).size, seen.length, "no unit runs twice")
    for (const file of all) {
      const parts = seen.filter(entry => entry.startsWith(`${file}#`)).map(entry => entry.slice(file.length + 1))
      assert.ok(parts.length === 1 && parts[0] === "whole" || parts.length > 1 && parts.sort().join() === Array.from({ length: parts.length }, (_, i) => `${i + 1}/${parts.length}`).join(), `${file}: ${parts}`)
    }
  }
  // A 40 s file with 3 top-level tests splits 3 ways (not more than it declares); a 9 s file 2 ways.
  assert.equal(units([all[0]!], weights, () => 3).length, 3)
  assert.equal(units([all[1]!], weights, () => 3).length, 2)
  assert.equal(units([all[2]!], weights, () => 3).length, 1)
})
