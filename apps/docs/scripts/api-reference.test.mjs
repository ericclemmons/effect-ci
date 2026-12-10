import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { parse } from "@babel/parser"
import { pages, root, sidebar } from "../src/repository.mjs"

/** Runtime (value) exports of a TypeScript module; types are documented by their values. */
export const valueExports = (path) => parse(readFileSync(resolve(root, path), "utf8"), { sourceType: "module", plugins: ["typescript"] })
  .program.body.filter(node => node.type === "ExportNamedDeclaration" && node.exportKind !== "type")
  .flatMap(({ declaration, specifiers }) => [
    ...(declaration && !declaration.type.startsWith("TS") && !declaration.declare
      ? declaration.id ? [declaration.id.name] : declaration.declarations.map(item => item.id.name) : []),
    ...specifiers.filter(item => item.exportKind !== "type").map(item => item.exported.name),
  ])

const referencePages = () => {
  const links = sidebar().find(group => group.label === "Reference").items
    .flatMap(item => item.items ? item.items.map(child => child.link) : [item.link])
  const ids = new Set(links.map(link => link.split("#")[0].replace(/^\/|\/$/g, "")))
  return pages().filter(page => ids.has(page.id))
}

const mentions = (body, name) => new RegExp(`(CI\\.|\`|#symbol=)${name}\\b`).test(body)

test("every public export is mentioned on a Reference page", () => {
  const reference = referencePages().map(page => page.body).join("\n")
  const manifest = JSON.parse(readFileSync(resolve(root, "packages/effect-ci/package.json"), "utf8"))
  const subpaths = Object.keys(manifest.exports).filter(path => path !== "." && path !== "./package.json")
    .map(path => `effect-ci/${path.slice(2)}`)
  const missing = [
    ...valueExports("packages/ci/src/index.ts").filter(name => !mentions(reference, name)).map(name => `CI.${name}`),
    ...subpaths.filter(path => !reference.includes(path)),
  ]
  assert.deepEqual(missing, [], `Undocumented public API (mention each as \`CI.name\` on a Reference page):\n  ${missing.join("\n  ")}`)
})
