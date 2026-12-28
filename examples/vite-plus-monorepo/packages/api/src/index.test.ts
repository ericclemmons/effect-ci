import { expect, test } from "vite-plus/test"
import { user } from "./index.ts"

test("user", () => {
  expect(user("ada")).toEqual({ name: "Ada" })
})
