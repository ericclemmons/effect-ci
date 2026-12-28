import { expect, test } from "vite-plus/test"
import { heading } from "./index.ts"

test("heading", () => {
  expect(heading("ada")).toEqual("<h1>Ada</h1>")
})
