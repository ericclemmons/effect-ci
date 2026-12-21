import assert from "node:assert/strict"
import test from "node:test"
import { pushUntilFound, type PushResult } from "./push.ts"

const result = (fields: Partial<PushResult>): PushResult => ({ status: 128, lines: [], approvals: [], ...fields })

test("ci push pushes again while git says not found and the host said nothing", async () => {
  const answers = [result({ notFound: true }), result({ notFound: true }), result({ status: 0, lines: ["✓ main → abc"] })]
  const waits: number[] = [], logs: string[] = []
  const pushed = await pushUntilFound(async () => answers.shift()!, async ms => { waits.push(ms) }, line => logs.push(line))
  assert.equal(pushed.status, 0)
  assert.deepEqual(waits, [3000, 5000])
  assert.equal(logs[0], "effect-ci: the host is not serving this repository yet; pushing again in 3s")
})

test("ci push never retries a refused or failed run, or any other git error", async () => {
  for (const answer of [result({ lines: ["✗ main abc: checks failed"], notFound: true }), result({}), result({ status: 1, lines: ["✗ main abc"] })]) {
    let calls = 0
    await pushUntilFound(async () => (calls++, answer), async () => {}, () => {})
    assert.equal(calls, 1)
  }
})

test("ci push gives up after its last retry", async () => {
  let calls = 0
  const pushed = await pushUntilFound(async () => (calls++, result({ notFound: true })), async () => {}, () => {}, [1, 2])
  assert.equal(calls, 3)
  assert.equal(pushed.notFound, true)
})
