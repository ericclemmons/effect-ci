import { expect, test } from "bun:test"
import { greeting } from "./greeting.ts"

test("greets", () => {
  expect(greeting("bun")).toStartWith("hello")
})
