import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")

test("the homepage states no time or cost until a current run backs it (CLAIMS)", () => {
  // Two sections may show recorded times: the push that changes nothing, and the waterfall.
  // Each says "dependencies unchanged", and its source note names release, commit or run, and date.
  const time = /\$\d|\d(\.\d+)?\s?(s|ms|seconds|minutes)\b/
  let rest = homepage.slice(homepage.indexOf('class="landing"'))
  for (const id of ["nothing-changed", "waterfall"]) {
    const section = homepage.match(new RegExp(`<section class="feature[^"]*" id="${id}"[^]*?</section>`))?.[0] ?? ""
    rest = rest.replace(section, "")
    if (!time.test(section.replace(/<[^>]+>/g, ""))) continue
    assert.match(section, /dependencies unchanged/, `${id}: a time names its condition`)
    assert.match(section, /title="[^"]*effect-ci \d+\.\d+\.\d+[^"]*\b[0-9a-f]{7,40}\b[^"]*\b20\d\d-\d\d-\d\d/, `${id}: a time names its release, commit or run, and date`)
  }
  const text = rest.replace(/<(style|script)[^]*?<\/\1>/g, "").replace(/<[^>]+>/g, "")
  assert.doesNotMatch(text, time)
  assert.doesNotMatch(homepage, /class="ts"/, "no timestamp gutters")
  for (const cut of ["reused-checks", "cost", "real-world", "run-replay", "case-study", "dogfood"]) assert.doesNotMatch(homepage, new RegExp(`id="${cut}"`), `${cut} was cut`)
  for (const page of ["effect-replay", "turbo-split-bench", "fanout-reuse-bench"]) assert.ok(!existsSync(resolve(output, "examples", page)), `${page} is not published`)
})

test("About is separate from Getting started and Install keeps the setup instructions", () => {
  const navigation = sidebar()
  assert.ok(navigation.some(item => item.label === "About" && item.link === "/"))
  const gettingStarted = navigation.find(item => item.label === "Getting started").items
  assert.ok(gettingStarted.some(item => item.label === "Install" && item.link === "/install/"))
  assert.ok(!gettingStarted.some(item => item.link === "/"))
  const install = readFileSync(resolve(output, "install/index.html"), "utf8")
  assert.match(install, /id="try-it-locally"/)
  assert.match(install, /id="run-ci-on-your-own-cloudflare-host"/)
  assert.doesNotMatch(install, /data-replay/)
  assert.doesNotMatch(homepage, /id="try-it-locally"/)
  assert.match(homepage, /href="\/install\/"/)
})

test("the hero leads straight into the features; the walkthrough stays on Effect CI", () => {
  assert.doesNotMatch(homepage, /id="typical-ci-vs-effect-ci"|class="compare-all"/, "the at-a-glance table was cut")
  const walkthrough = readFileSync(resolve(output, "walkthrough/index.html"), "utf8")
  assert.doesNotMatch(walkthrough, /id="effect-ci-vs-github-actions"/)
  assert.doesNotMatch(walkthrough.slice(walkthrough.indexOf('<h1')), /GitHub Actions/)
})

test("the homepage is a landing page: prototype banner, then each value proposition with its proof", () => {
  const landing = homepage.slice(homepage.indexOf('class="landing"'))
  assert.match(landing, /Prototype[^]*?Effect Days[^]*?December 2026/, "the prototype banner leads")
  // The page leads with the agent demo (push, failure, fix, land), then trying it locally.
  const top = landing.slice(0, landing.indexOf('id="feature-matrix"'))
  assert.ok(top.indexOf("Effect Days") < top.indexOf('id="push-errors"'), "the banner comes before the demo")
  assert.match(top, /id="push-errors"[^]*?class="window[^"]*agent-loop[^]*?✗ main was not updated[^]*?✓ main →[^]*?id="try-it"[^]*?no server[^]*?npm i -g cf effect-ci[^]*?ci list[^]*?ci run build/i, "agent demo, then try it locally")
  // The feature matrix ranks what typical CI leaves to you; every row links to its proof.
  const matrix = landing.slice(landing.indexOf('id="feature-matrix"'), landing.indexOf('id="speed"'))
  const rows = [...matrix.matchAll(/<a class="row"[^>]*href="#([^"]+)"/g)].map(([, id]) => id)
  assert.deepEqual(rows.slice(0, 5), ["speed", "push-errors", "planning", "approvals", "green-main"], "ranked: fast, git push, plan, approvals, protected main")
  for (const id of rows) assert.ok(homepage.includes(`id="${id}"`), id)
  assert.doesNotMatch(landing, />Source: |<details class="mrow"|cancel-in-progress: true\n/, "no source footers, no collapsed rows")
  assert.doesNotMatch(landing, /--delete-branch|--set-upstream|Prototype\.<\/strong> CI experiments/, "examples show intent only")
  assert.doesNotMatch(landing, /effect-ci-bench|0db135ec/, "no real account or namespace")
  // Every section names one differentiator and shows it running: a terminal, a graph or code.
  const sections = [...landing.matchAll(/<section class="feature[^"]*" id="([^"]+)"[^]*?(?=<section class="feature|<section class="end"|<section class="case|<h2 class="chapter")/g)]
  assert.ok(sections.length >= 12, `${sections.length} sections`)
  // Features with a GitHub equivalent compare Effect CI on the left with GitHub Actions on the right.
  // One window per comparison, split down the middle: Effect CI left, GitHub Actions right.
  const split = /class="panes[^"]*\btwo\b|class="window[^"]*\bide\b/
  // Monorepos show Effect CI alone: a recorded profile of each workspace.
  assert.ok(sections.filter(([html]) => split.test(html)).length >= 3, "features are split-window comparisons")
  assert.doesNotMatch(landing, /class="side typical/, "no separate side-by-side windows")
  assert.doesNotMatch(landing.slice(landing.indexOf('id="planning"'), landing.indexOf('id="approvals"')), split, "planning has no GitHub equivalent")
  for (const [html, id] of sections) assert.match(html, /class="term|class="graph"|class="window|class="hub"|astro-code/, `${id} shows its proof`)
  assert.doesNotMatch(landing, /artifacts-ci|id="lineage"/i, "no lineage section")
  // Real names and real output: no placeholder checks, no `# …` or `// …` standing in for code or actions.
  assert.doesNotMatch(landing, /check-a|check-b|🔏|# …|\/\/ …|# edit |push 2|4 of 4/, "no placeholders")
  for (const [html, id] of sections) if (/class="docs"/.test(html)) assert.match(html, /<a class="docs"[^>]*>Docs →<\/a>/, `${id}: a muted Docs → link on the headline row`)
  // The built-in places to answer are the terminal and Cloudflare's dashboard; Slack is a layer.
  const asks = landing.slice(landing.indexOf('id="typescript"'), landing.indexOf('id="swappable-layers"'))
  assert.match(asks, /Approve\? \[y\/n, Enter to answer later\] y[^]*?Cloudflare&#39;s dashboard/, "the prompt, then the dashboard")
  const approvals = landing.slice(landing.indexOf('id="swappable-layers"'), landing.indexOf('id="agent-output"'))
  for (const tab of ["Slack", "Phone"]) assert.match(approvals, new RegExp(`data-tab-for="[a-z]+"[^>]*>${tab.replace(/[()]/g, "\\$&")}<`), tab)
  assert.match(approvals, /Ship it\?[^]*?>Approve<[^]*?>Reject</, "Slack shows the real Approve and Reject buttons")
  assert.doesNotMatch(approvals, /GitHub Actions|\.github\/|github\.com/, "approvals have no GitHub equivalent")
  for (const cut of ["under-the-hood", "how-it-works", "concurrent", "effect-week-intro", "fast", "never-runs"]) assert.doesNotMatch(landing, new RegExp(`id="${cut}"`), `${cut} was cut`)
})

// The one docs page allowed to say Wrangler: the host page embeds the allowlisted receipt
// oidc-shared-app.json (NOWRANGLER-1, #703; scripts/cf-only.test.ts guards the rest of the repo).
const wranglerPages = ["apps/effect-ci/index.html"]

test("Wrangler is dead: never on the landing page, and no new docs page mentions it", () => {
  assert.doesNotMatch(homepage, /wrangler/i, "deploys use cf deploy")
  const allowed = new Set(wranglerPages)
  const pages = readdirSync(output, { recursive: true }).filter(file => String(file).endsWith("index.html"))
  // The page's own content, not the sidebar.
  const main = (html) => (html.match(/<main[^]*?<\/main>/)?.[0] ?? "").replace(/<script[^]*?<\/script>/g, "")
  const mentions = pages.filter(file => /wrangler/i.test(main(readFileSync(resolve(output, String(file)), "utf8"))))
  for (const file of mentions) assert.ok(allowed.has(String(file)), `${file} mentions Wrangler: use cf (agent symptom: deploy docs still say wrangler)`)
})
