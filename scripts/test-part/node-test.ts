// `node:test` for one part of a test file (TEST_PART=<i>/<k>; see register.ts). Top-level tests
// and suites are numbered in the order the file declares them; the n-th runs only in part
// (n mod k) + 1, so each runs in exactly one part, and is reported as skipped in the others.
// Tests declared inside a suite or a test belong to it and are never split.
import { AsyncLocalStorage } from "node:async_hooks"
import * as nodeTest from "node:test"

const part = process.env.TEST_PART?.match(/^(\d+)\/(\d+)$/)
if (!part) throw new Error(`TEST_PART is <i>/<k>, not ${process.env.TEST_PART}`)
const [index, count] = [Number(part[1]), Number(part[2])]
const skipReason = `in another part of this file (TEST_PART ${index}/${count})`

const nested = new AsyncLocalStorage<true>()
let declared = 0
type Declare = (...args: Array<any>) => any
const split = (declare: Declare): Declare => (...args) => {
  if (nested.getStore()) return declare(...args)
  const fnAt = args.findIndex(arg => typeof arg === "function")
  const mine = declared++ % count === index - 1
  if (mine) {
    // What it declares inside itself (a suite's tests, a test's subtests) isn't top level.
    if (fnAt >= 0) { const fn = args[fnAt]; args[fnAt] = function (this: unknown, ...inner: Array<unknown>) { return nested.run(true, () => fn.apply(this, inner)) } }
    return declare(...args)
  }
  const name = typeof args[0] === "string" ? args[0] : undefined
  const options = fnAt === 1 || args.length < 2 || typeof args[1] !== "object" ? {} : args[1]
  return name === undefined ? declare({ ...args[0], skip: skipReason }, () => {}) : declare(name, { ...options, skip: skipReason }, () => {})
}

const test = Object.assign(split(nodeTest.test), nodeTest.test)
export default test
export { test }
export const it = Object.assign(split(nodeTest.it), nodeTest.it)
export const describe = Object.assign(split(nodeTest.describe), nodeTest.describe)
export const suite = Object.assign(split(nodeTest.suite), nodeTest.suite)
export const { after, afterEach, assert, before, beforeEach, expectFailure, getTestContext, mock, only, run, skip, snapshot, todo } = nodeTest as any
