import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { compatibility, exampleFiles } from "../src/compatibility.mjs"
import { root, sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")
const features = readFileSync(resolve(output, "examples/features/index.html"), "utf8")
const links = [...features.matchAll(/<span class="feature-title"[^>]*>\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)]
  .map(([, href, title]) => ({ href, title }))

test("feature links reach the relevant guides and sections", () => {
  for (const [title, href] of [
    ["Check changes before pushing", "/walkthrough/"],
    ["Recover from a deploy failure after migration", "/examples/d1-migration/#rollback-is-not-filesystem-rewind"],
  ]) assert.equal(links.find(link => link.title === title)?.href, href)
})

test("About and Feature parity offer a sidebar toggle before the navigation filter", () => {
  for (const page of [homepage, features]) {
    const [toggle] = page.match(/<button\b[^>]*aria-label="Toggle sidebar"[^>]*>/) ?? []
    assert.ok(toggle?.includes('aria-expanded="true"'))
    assert.ok(toggle.includes('aria-keyshortcuts="Control+B Meta+B"'))
    const [, target] = toggle.match(/aria-controls="([^"]+)"/)
    const panel = page.slice(page.indexOf(toggle)).split(`id="${target}"`).at(1)?.split("</aside>").at(0)
    assert.ok(panel?.includes("data-nb-sidebar-tree"))
    assert.ok(panel.includes('aria-label="Filter navigation"'))
  }
})

test("every linked feature has a built page and section", () => {
  const markdown = readFileSync(resolve(output, "examples/node-npm/index.md"), "utf8")
  assert.ok(markdown.includes("https://github.com/ericclemmons/effect-ci/blob/main/examples/node-npm/.agents/ci/actions.ts#L"))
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

test("every feature row links a GitHub Actions or Effect CI example", () => {
  const rows = [...features.matchAll(/<details class="feature"[\s\S]*?<\/details>/g)].map(([row]) => row)
  assert.ok(rows.length > 50, "Feature rows must be present")
  assert.equal(links.length, rows.length, "every row links its example")
  for (const row of rows) {
    const title = row.match(/<span class="feature-title"[^>]*>\s*<a [^>]*>([^<]+)/)?.[1]
    assert.match(row, /data-recipe="[^"]+"/, title)
    assert.ok(!row.includes("No GitHub Actions comparison") || !row.includes("No Effect CI workflow"), `${title} shows no workflow`)
  }
  const header = "### Group\n\n| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |\n| --- | :---: | :---: | :---: | :---: |\n"
  const paths = exampleFiles(root)
  assert.throws(() => compatibility(`${header}| Create and clean up PR preview deployments | 🔜 | 🔜 | 🔜 | 🔜 |\n`, {}, paths), /links no GitHub Actions or Effect CI example/)
  assert.throws(() => compatibility(`${header}| [Roll out a Worker with health checks](./health-mediated-release) | 🔜 | 🔜 | 🔜 | 🔜 |\n`, {}, paths), /links no GitHub Actions or Effect CI example/)
  assert.throws(() => compatibility(`${header}| [Run CI with npm](./node-npm) | — | — | — | — |\n`, {}, paths), /no applicable environment/)
  const extra = compatibility(header, { "../examples/fanout-reuse-bench/README.md": "# Bench", "../examples/turbo-ci/README.md": "# Turbo" }, paths)
  assert.deepEqual(extra.flatMap(group => group.rows.map(row => row.recipe)), ["turbo-ci"], "unlisted examples without a workflow get no row")
})
