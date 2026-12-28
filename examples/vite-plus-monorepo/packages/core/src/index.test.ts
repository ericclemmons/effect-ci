import { expect, test } from "vite-plus/test"
import { title } from "./index.ts"

test("title", () => {
  expect(title("ada")).toEqual("Ada")
})
