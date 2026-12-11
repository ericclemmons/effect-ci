import { expect, test } from "bun:test"
import { greeting } from "./src/greeting.ts"

test("greets", () => {
  expect(greeting("bun")).toStartWith("hello")
})
