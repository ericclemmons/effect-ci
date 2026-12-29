import { expect, test } from "vite-plus/test"
import { page } from "./page.ts"

test("page", () => {
  expect(page("ada")).toEqual("<h1>Ada</h1><p>Admin</p>")
})
