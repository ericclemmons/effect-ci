import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import data from "../src/measured.json" with { type: "json" }
import { duration, measured, median, worst } from "../src/measured.mjs"
import { sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")

const plain = (html) => html.replace(/<(style|script)[^]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ")

test("the homepage's only times are the measured ones, each with its run id", () => {
  const landing = homepage.slice(homepage.indexOf('class="landing"'))
  const section = landing.match(/<section class="measured"[^]*?<\/section>/)?.[0]
  assert.ok(section, "the measured section")
  assert.doesNotMatch(plain(landing.replace(section, "")), /\$\d|\d(\.\d+)?\s?(s|ms|seconds|minutes)\b/)
  assert.doesNotMatch(plain(section), /\b(always|instant\w*|fast\w*|slow\w*|cheap\w*)\b/i, "it states what was measured, no more")
  for (const name of data.checks) assert.ok(section.includes(`>${name}<`), name)
  if (measured(data).draft) return
  const shows = (id, values) => {
    const at = section.indexOf(`id="measured-${id}"`)
    const next = section.indexOf('id="measured-', at + 1)
    const html = section.slice(at, next < 0 ? undefined : next)
    for (const value of values) assert.ok(html.includes(value), `${id}: ${value}`)
  }
  for (const { id, tries } of data.rows)
    shows(id, [...["github", "effect"].map(side => duration(median(tries.map(entry => entry[side])))), ...tries.flatMap(({ commit, github, effect }) =>
      [commit, `${data.project.fork}/actions/runs/${github.run}`, duration(github.seconds), effect.run, duration(effect.seconds)])])
  for (const { id, samples } of data.also)
    shows(id, [duration(median(samples)), ...samples.length > 1 ? [`worst ${duration(worst(samples))}`] : [], ...samples.map(({ run }) => run)])
  for (const value of [data.version, data.date, data.excerpt.run, data.project.name, data.project.url, data.project.fork, data.project.without, duration(data.project.own.seconds)]) assert.ok(section.includes(value), value)
})

test("a missing measurement fails the build", () => {
  const entry = (github, effect, reran) => ({ commit: "abc1234", github: { run: "1", seconds: github, queued: 0 }, effect: { run: "artifacts-queue-app-1", url: null, seconds: effect, reran } })
  const row = { id: "core", label: "A change", column: "Core", tries: [entry(9, 2, ["test"]), entry(80, 90, ["test"]), entry(70, 3.25, ["lint", "test"])] }
  const samples = [9, 80, 30].map((seconds, index) => ({ run: `run-${index}`, seconds }))
  const full = { date: "2026-12-21", version: "0.1.1", project: { name: "App", url: "https://github.com/a/app", what: "an app", fork: "https://github.com/b/app", without: "deploy", own: { run: "2", seconds: 60 } }, measures: "Push to last check.", checks: ["lint", "test"], rows: [row],
    ranOn: { github: "One runner.", effect: "Containers." }, also: [{ id: "warm", label: "Warm", from: "x", samples }, { id: "failing", label: "Failing", from: "x", samples: [{ run: "run-3", seconds: 1 }] }],
    excerpt: { run: "artifacts-queue-app-1", lines: ["$ ci push"] } }
  const shown = measured(full, {})
  assert.deepEqual([shown.rows[0].github.time, shown.rows[0].effect.time, shown.rows[0].reran, shown.rows[0].ran], ["1 m 10 s", "3.3 s", [1, 3], "1 to 2"])
  assert.deepEqual(shown.also.map(({ median, worst }) => [median, worst]), [["30 s", "1 m 20 s"], ["1.0 s", undefined]])
  const broken = (change) => ({ rows: [{ ...row, tries: [...row.tries.slice(1), { ...row.tries[0], ...change }] }] })
  const [{ github, effect }] = row.tries
  for (const change of [{ date: null }, { version: null }, { measures: null }, { project: { ...full.project, fork: null } }, { project: { ...full.project, without: null } }, { checks: [] }, { rows: [{ ...row, label: null }] }, { ranOn: { github: null, effect: "x" } }, { rows: [] },
    { rows: [{ ...row, tries: row.tries.slice(1) }] }, broken({ commit: null }), broken({ github: { ...github, seconds: null } }), broken({ github: { ...github, queued: null } }),
    broken({ effect: { ...effect, seconds: null } }), broken({ effect: { ...effect, reran: null } }), broken({ effect: { ...effect, reran: ["typo"] } }),
    { also: [{ id: "cold", label: "Cold", from: "x", samples: [{ seconds: 1 }] }] },
    { also: [{ id: "cold", label: "Cold", from: "x", samples: [] }] }, { excerpt: { run: null, lines: [] } }, { excerpt: { ...full.excerpt, lines: ["you@example.com"] } }])
    assert.throws(() => measured({ ...full, ...change }, {}), /measured\.json is missing/, JSON.stringify(change))
  assert.throws(() => measured({ ...full, date: null }, { MEASURED_DRAFT: "1", CI: "true" }), /missing/, "CI never publishes a draft")
})

test("the homepage keeps its cut sections cut", () => {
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
