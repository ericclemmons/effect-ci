import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { compatibility, exampleFiles, features as comparisons } from "../src/compatibility.mjs"
import { root, sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")
const features = readFileSync(resolve(output, "examples/features/index.html"), "utf8")
const links = [...features.matchAll(/<span class="feature-title"[^>]*>\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)]
  .map(([, href, title]) => ({ href, title }))

test("feature links reach the relevant guides and sections", () => {
  for (const [title, href] of [
    ["Run shell commands", "/examples/system-package/#use-the-tool"],
    ["Run package manager scripts", "/examples/zero-config/#start-with-your-package-scripts"],
  ]) assert.equal(links.find(link => link.title === title)?.href, href)
  const bucket = label => sidebar().find(group => group.label === label).items
  assert.ok(bucket("Examples").some(item => item.link === "/walkthrough/"))
  assert.ok(bucket("Why Effect CI").some(item => item.link === "/examples/dependency-aware-reruns/"))
  assert.ok(bucket("Reference").some(item => item.items?.some(child => child.link === "/examples/workspace/")))
  assert.doesNotMatch(features, /data-recipe="(demo|runner-selection|dynamic-worker-checks|gitlab-source)"/)
})

test("Features offers a sidebar toggle before the navigation filter; the landing page has no sidebar", () => {
  assert.doesNotMatch(homepage, /aria-label="Toggle sidebar"/, "the homepage is a full-width landing page")
  assert.match(homepage, /href="\/examples\/features\/"/, "the landing page links into the docs")
  for (const page of [features]) {
    const [toggle] = page.match(/<button\b[^>]*aria-label="Toggle sidebar"[^>]*>/) ?? []
    assert.ok(toggle?.includes('aria-expanded="true"'))
    assert.ok(toggle.includes('aria-keyshortcuts="Control+B Meta+B"'))
    const [, target] = toggle.match(/aria-controls="([^"]+)"/)
    const panel = page.slice(page.indexOf(toggle)).split(`id="${target}"`).at(1)?.split("</aside>").at(0)
    assert.ok(panel?.includes("data-nb-sidebar-tree"))
    assert.ok(panel.includes('aria-label="Filter navigation"'))
  }
})

test("the icon every page links to is our logo", () => {
  assert.match(features, /<link rel="icon"[^>]* href="\/favicon\.svg"/)
  assert.equal(readFileSync(resolve(output, "favicon.svg"), "utf8"), readFileSync(resolve(root, "apps/effect-ci/assets/bolt-stack.svg"), "utf8"))
})

test("no page links to something only we can open", () => {
  const ours = /^https:\/\/((?!effect-ci-docs\.)[^/]+\.ericclemmons\.workers\.dev|dash\.cloudflare\.com\/[a-f0-9]{32}|[^/]+\.slack\.com\/archives|github\.com\/ericclemmons\/effect-ci-private)/
  const pages = globSync("**/*.html", { cwd: output })
  assert.ok(pages.length > 0, "the site is built")
  const dead = pages.flatMap(page => [...readFileSync(resolve(output, page), "utf8").matchAll(/href="([^"]+)"/g)]
    .filter(([, href]) => ours.test(href)).map(([, href]) => `${page}: ${href}`))
  assert.deepEqual(dead, [])
})

test("every linked feature has a built page and section", () => {
  const markdown = readFileSync(resolve(output, "examples/node-npm/index.md"), "utf8")
  assert.ok(readFileSync(resolve(output, "examples/custom-runner-image/index.md"), "utf8")
    .includes("https://github.com/ericclemmons/effect-ci/blob/main/test/apps/example-runner/cloudflare.config.ts#L"))
  assert.ok(markdown.includes("export const lint"), "Markdown exports include source snippets")
  assert.ok(markdown.includes("/examples/node-pnpm/"), "Markdown exports resolve documentation links")
  assert.ok(readFileSync(resolve(output, "llms.txt"), "utf8").includes("/examples/llms.txt"))
  assert.ok(readFileSync(resolve(output, "examples/llms.txt"), "utf8").includes("/examples/node-npm/index.md"))
  assert.ok(links.length > 0, "Feature table links must be present")
  for (const { href, title } of links) {
    const url = new URL(href, "https://docs.example")
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), `${title}: ${href}`)
  }
})

test("Features follows About and links to the five goals", () => {
  const navigation = sidebar()
  assert.deepEqual(navigation.slice(0, 2), [{ label: "About", link: "/" }, { label: "Features", link: "/examples/features/" }])
  assert.match(features, /<h1[^>]*>Features<\/h1>/)
  for (const goal of ["Set up your toolchain", "Run and test", "Reuse and split work", "Control what runs", "Ship safely"]) {
    const id = goal.toLowerCase().replaceAll(" ", "-")
    assert.ok(features.includes(`href="#${id}"`), goal)
    assert.match(features, new RegExp(`<h2[^>]*id="${id}"[^>]*>${goal}</h2>`))
  }
})

test("every feature row compares two runnable workflows", () => {
  const rows = [...features.matchAll(/<details class="feature"[\s\S]*?<\/details>/g)].map(([row]) => row)
  assert.ok(rows.length > 0, "Feature rows must be present")
  assert.equal(links.length, rows.length, "every row links its example")
  for (const row of rows) {
    const title = row.match(/<span class="feature-title"[^>]*>\s*<a [^>]*>([^<]+)/)?.[1]
    assert.match(row, /data-recipe="[^"]+"/, title)
    assert.equal(row.match(/class="cell"/g)?.length, 2, title)
    assert.match(row, /data-nb-tab-label="github.yml"/, title)
    assert.match(row, /data-nb-tab-label="(ci.ts|package.json)"/, title)
    if (title === "Run package manager scripts") assert.ok(row.includes('data-nb-tab-label="package.json"'))
  }
  const header = "### Run and test\n\n| Recipe | What you can do | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |\n| --- | --- | :---: | :---: | :---: | :---: |\n"
  const paths = exampleFiles(root)
  assert.throws(() => compatibility(`${header}| Create and clean up PR preview deployments | 🔜 | 🔜 | 🔜 | 🔜 |\n`, paths), /links no GitHub Actions or Effect CI example/)
  assert.throws(() => compatibility(`${header}| [Roll out a Worker with health checks](./health-mediated-release) | 🔜 | 🔜 | 🔜 | 🔜 |\n`, paths), /links no GitHub Actions or Effect CI example/)
  assert.throws(() => compatibility(`${header}| [Test and build an npm project](./node-npm) | Run tests. | — | — | — | — |\n`, paths), /no applicable environment/)
  assert.throws(() => compatibility(`${header}| [Test and build an npm project](./node-npm) | ✅ | ✅ | ✅ | ✅ |\n`, paths), /needs a description/)
  const coverage = readFileSync(resolve(root, "examples/COVERAGE.md"), "utf8")
  for (const file of [".github/workflows/github.yml", ".agents/ci.ts"])
    assert.throws(() => comparisons(coverage, paths.filter(path => path !== `examples/node-npm/${file}`)), /node-npm needs both/)
})
