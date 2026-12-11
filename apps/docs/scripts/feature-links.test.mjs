import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")
const features = readFileSync(resolve(output, "examples/features/index.html"), "utf8")
const links = [...features.matchAll(/<span class="feature-title"[^>]*>\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)]
  .map(([, href, title]) => ({ href, title }))

test("feature links reach the relevant guides and sections", () => {
  for (const [title, href] of [
    ["Run CI remotely from the CLI", "/walkthrough/#4-run-it-on-your-cloudflare"],
    ["Request release approval in Discord", "/apps/effect-ci/#discord--slack-notifications-and-hitl"],
    ["Recover from a deploy failure after migration", "/examples/d1-migration/#rollback-is-not-filesystem-rewind"],
  ]) assert.equal(links.find(link => link.title === title)?.href, href)
})

test("every linked feature has a built page and section", () => {
  assert.ok(homepage.includes('data-nb-sidebar-tree'))
  assert.ok(homepage.includes('aria-label="Filter navigation"'))
  const markdown = readFileSync(resolve(output, "examples/node-npm/index.md"), "utf8")
  assert.ok(markdown.includes("https://github.com/ericclemmons/effect-ci/blob/main/examples/node-npm/.cloudflare/ci/actions.ts#L"))
  assert.ok(markdown.includes("export const install"), "Markdown exports include source snippets")
  assert.ok(markdown.includes("/examples/node-pnpm/"), "Markdown exports resolve documentation links")
  assert.ok(readFileSync(resolve(output, "llms.txt"), "utf8").includes("/examples/llms.txt"))
  assert.ok(readFileSync(resolve(output, "examples/llms.txt"), "utf8").includes("/examples/node-npm/index.md"))
  assert.ok(links.length > 50, "Feature table links must be present")
  for (const { href, title } of links) {
    const url = new URL(href, "https://docs.example")
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), `${title}: ${href}`)
  }
})

test("feature parity is discoverable under Reference", () => {
  const navigation = sidebar()
  assert.ok(navigation.find(group => group.label === "Reference").items.some(item =>
    item.label === "Feature parity" && item.link === "/examples/features/"))
  assert.ok(!navigation.find(group => group.label === "Getting started").items.some(item =>
    item.link === "/examples/features/"))
  assert.match(features, /<h1[^>]*>Feature parity<\/h1>/)
})
