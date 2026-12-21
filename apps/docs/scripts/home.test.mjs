import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")
const replay = JSON.parse(readFileSync(resolve(import.meta.dirname, "../src/run-replay.json"), "utf8"))
const week = JSON.parse(readFileSync(resolve(import.meta.dirname, "../src/effect-week.json"), "utf8"))

test("the homepage replays a real run of each scenario side by side, finished before JavaScript loads", () => {
  assert.match(homepage, /id="run-replay"/)
  assert.deepEqual(replay.scenes.map(scene => scene.id), ["branch", "merge", "rebase", "squash"])
  for (const scene of replay.scenes) {
    assert.match(homepage, new RegExp(`data-tab="${scene.id}"`))
    for (const side of ["github", "effect"]) {
      const lines = scene[side].lines
      assert.ok(lines.length > 3, `${scene.id} ${side} has its log`)
      assert.ok(lines.every(([at], i) => i === 0 || at >= lines[i - 1][0]), `${scene.id} ${side} lines are in time order`)
      assert.ok(lines.at(-1)[0] <= scene[side].total + 0.01, `${scene.id} ${side} ends at its total`)
    }
    assert.ok(scene.effect.total < scene.github.total)
    assert.match(homepage, new RegExp(`id="replay-${scene.id}"[^]*?data-scrub`), `${scene.id} has a scrubbable timeline`)
  }
  assert.match(homepage, /\$ ci push/)
  assert.doesNotMatch(homepage, /\$ effect-ci /, "commands use the ci alias")
  assert.match(homepage, /These files already passed in/)
  assert.doesNotMatch(homepage, /data-node="runner"/, "the factory animation is gone")
})

test("the hero's week numbers come from the pilot week's data", () => {
  for (const side of ["github", "effect"]) {
    const { runs, totals } = week[side]
    assert.equal(runs.filter(run => run.kind === "push").length, totals.pushes)
    assert.equal(runs.filter(run => run.kind === "merge").length, totals.merges)
  }
  // GitHub's half is measured: its runs and pushes are the same commits Effect CI's half replays.
  assert.deepEqual(week.effect.runs.map(run => run.sha), week.github.runs.map(run => run.sha))
  assert.equal(week.effect.totals.mainVerified, week.effect.totals.merges, "the merge queue verifies every merge before it lands")
  assert.ok(!week.effect.runs.some(run => run.kind === "merge" && run.jobs.some(job => job[4] === "c")), "main is never cancelled")
  assert.match(homepage, new RegExp(`${week.effect.totals.mainVerified} / ${week.effect.totals.merges}[^]*?vs ${week.github.totals.mainVerified} / ${week.github.totals.merges}`))
  assert.doesNotMatch(homepage, /id="effect-week"/, "the week widget was cut from the landing page")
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

test("Effect CI vs GitHub breaks each run into the same steps, each with its reason", () => {
  assert.match(homepage, /id="run-replay"[^>]*>Effect CI vs GitHub</)
  for (const scene of replay.scenes) {
    const panel = homepage.match(new RegExp(`id="replay-${scene.id}"[^]*?class="terms"`))?.[0]
    assert.ok(panel, scene.id)
    const steps = [...panel.matchAll(/data-step="(\w+)"/g)].map(([, key]) => key)
    assert.deepEqual(steps, ["push", "wait", "setup", "install", "checks", "wrapup"], `${scene.id} has the same steps on both sides`)
    // Every GitHub phase is a step with its real duration.
    for (const phase of scene.github.phases) assert.ok(steps.includes(phase.key), `${scene.id} github ${phase.key}`)
    if (scene.effect.phases.some(phase => phase.key === "install")) assert.match(panel, /warm snapshot/)
    else assert.match(panel, /check reuse by tree: these files already passed in \w{7}/)
    assert.match(panel, /waiting for a runner VM/)
    // The same terminal pane and timeline header as the rest of the page.
    assert.match(panel, /class="timeline[^"]*axis-only[^]*?class="flag"/, `${scene.id}: the shared timeline header`)
    assert.doesNotMatch(panel, /Effect CI done/, `${scene.id}: no label that repeats the terminal`)
  }
  assert.match(homepage, /id="run-replay"[^]*?class="pane[^"]*stamps[^]*?class="ts"[^>]*>0:00\.00</, "the replay's terminals are the shared pane with a timestamp gutter")
  assert.doesNotMatch(homepage.slice(homepage.indexOf('id="run-replay"')), /nb-success|#3fb950/, "orange and gray, no green")
})

test("the hero leads straight into the features; the walkthrough stays on Effect CI", () => {
  assert.doesNotMatch(homepage, /id="typical-ci-vs-effect-ci"|class="compare-all"/, "the at-a-glance table was cut")
  const walkthrough = readFileSync(resolve(output, "walkthrough/index.html"), "utf8")
  assert.doesNotMatch(walkthrough, /id="effect-ci-vs-github-actions"/)
  assert.doesNotMatch(walkthrough.slice(walkthrough.indexOf('<h1')), /GitHub Actions/)
})

test("the homepage is a landing page: prototype banner, then each value proposition with its proof and sourced numbers", () => {
  const landing = homepage.slice(homepage.indexOf('class="landing"'))
  assert.match(landing, /Prototype[^]*?Effect Days[^]*?December 2026/, "the prototype banner leads")
  // The page leads with the agent demo (push, failure, fix, land), then trying it locally.
  const top = landing.slice(0, landing.indexOf('id="feature-matrix"'))
  assert.ok(top.indexOf("Effect Days") < top.indexOf('id="push-errors"'), "the banner comes before the demo")
  assert.match(top, /id="push-errors"[^]*?class="window[^"]*agent-loop[^]*?✗ main was not updated[^]*?✓ main →[^]*?id="try-it"[^]*?no server[^]*?pnpm add --global effect-ci cf[^]*?ci list[^]*?ci run build/i, "agent demo, then try it locally")
  // The feature matrix ranks what typical CI leaves to you; every row links to its proof.
  const matrix = landing.slice(landing.indexOf('id="feature-matrix"'), landing.indexOf('id="speed"'))
  const rows = [...matrix.matchAll(/<a class="row"[^>]*href="#([^"]+)"/g)].map(([, id]) => id)
  assert.deepEqual(rows.slice(0, 5), ["speed", "push-errors", "planning", "approvals", "green-main"], "ranked: fast, git push, plan, approvals, protected main")
  for (const id of rows) assert.ok(homepage.includes(`id="${id}"`), id)
  // The reuse race runs one merge commit on both CIs and names the checks.
  const hero = landing.slice(landing.indexOf('id="reused-checks"'), landing.indexOf('id="supersede"'))
  assert.match(hero, /aria-selected="true"[^>]*>\s*Merge commit/, "reuse opens on the merge commit")
  assert.match(hero, /median of \d+/, "tabs print medians and n")
  assert.match(hero, /class="dots"[^]*?data-replay-btn[^]*?data-pane[^]*?data-pane[^]*?class="timeline[^]*?class="axis"[^]*?class="lane [^]*?Effect CI[^]*?GitHub Actions/, "the terminal's title bar, the dark terminal, then the timeline: its time axis, one compact lane per CI")
  // Both panes highlight their running line, then their result: each knows when its run is done.
  const merge = hero.slice(hero.indexOf('data-tab-panel="merge"'), hero.indexOf('data-tab-panel="squash"'))
  assert.equal([...merge.matchAll(/data-pane data-done="\d+"/g)].length, 2, "each pane knows when its run finishes")
  assert.equal([...merge.matchAll(/class="lane /g)].length, 2, "one lane per CI")
  assert.equal([...merge.matchAll(/class="dots"/g)].length, 1, "both runs share one window")
  assert.match(merge, /class="flag"[^>]*><\/b>/, "a finish line marks when Effect CI is done, without a label")
  assert.doesNotMatch(hero, /remote: Processing|Runner Image|--delete-branch|host-run:/, "only the lines that carry the point")
  assert.match(hero, /▸ lint[^]*?▸ typecheck[^]*?▸ test[^]*?▸ build[^]*?✓ checks succeeded/)
  // Effect CI names each check it reused: ↺ reused from a signed receipt, ⚡ cached.
  assert.match(hero, /↺ lint[^]*?↺ typecheck[^]*?↺ test[^]*?⚡ build[^]*?✓ Workflow completed/)
  assert.doesNotMatch(hero, /4 of 4|🔏/, "the lanes carry no verdict; the terminal's last line is the result")
  for (const id of ["merge", "squash", "rebase"]) {
    const row = landing.match(new RegExp(`data-tab-panel="${id}"[^]*?</figure>`))?.[0]
    assert.ok(row, id)
    for (const check of ["lint", "typecheck", "test"]) assert.match(row, new RegExp(`↺ ${check}<`), `${id} ${check}`)
    assert.match(row, /⚡ build</, `${id} build`)
  }
  assert.doesNotMatch(landing, />Source: |<details class="mrow"|cancel-in-progress: true\n/, "no source footers, no collapsed rows")
  assert.doesNotMatch(landing, /--delete-branch|--set-upstream|Prototype\.<\/strong> CI experiments/, "examples show intent only")
  assert.doesNotMatch(landing, /effect-ci-bench|0db135ec/, "no real account or namespace")
  // Real-world runs and the Effect case study come after the features.
  assert.ok(landing.indexOf('id="trusted-checks"') < landing.indexOf('id="real-world"'))
  assert.ok(landing.indexOf('id="real-world"') < landing.indexOf('id="run-replay"') && landing.indexOf('id="run-replay"') < landing.indexOf('id="case-study"'))
  // Every section names one differentiator and shows it running: a terminal, a graph or code.
  const sections = [...landing.matchAll(/<section class="feature[^"]*" id="([^"]+)"[^]*?(?=<section class="feature|<section class="end"|<section class="case|<h2 class="chapter")/g)]
  assert.ok(sections.length >= 12, `${sections.length} sections`)
  // Features with a GitHub equivalent compare Effect CI on the left with GitHub Actions on the right.
  // One window per comparison, split down the middle: Effect CI left, GitHub Actions right.
  const split = /class="panes[^"]*\btwo\b|class="window[^"]*\bide\b/
  // Monorepos show Effect CI alone: a recorded profile of each workspace.
  assert.ok(sections.filter(([html]) => split.test(html)).length >= 6, "features are split-window comparisons")
  assert.doesNotMatch(landing, /class="side typical/, "no separate side-by-side windows")
  assert.doesNotMatch(landing.slice(landing.indexOf('id="planning"'), landing.indexOf('id="approvals"')), split, "planning has no GitHub equivalent")
  for (const [html, id] of sections) assert.match(html, /class="term|class="graph"|class="window|class="hub"|astro-code/, `${id} shows its proof`)
  // Every number links to where it was measured.
  for (const [, href] of landing.matchAll(/<a class="stat" href="([^"]+)"/g)) {
    const url = new URL(href, "https://docs.example")
    if (href.startsWith("#")) { assert.ok(homepage.includes(`id="${href.slice(1)}"`), href); continue }
    if (url.hostname !== "docs.example") continue
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), href)
  }
  assert.doesNotMatch(landing, /artifacts-ci|id="lineage"/i, "no lineage section")
  // Real names and real output: no placeholder checks, no `# …` or `// …` standing in for code or actions.
  assert.doesNotMatch(landing, /check-a|check-b|🔏|# …|\/\/ …|# edit |push 2|4 of 4/, "no placeholders")
  for (const [html, id] of sections) if (/class="docs"/.test(html)) assert.match(html, /<a class="docs"[^>]*>Docs →<\/a>/, `${id}: a muted Docs → link on the headline row`)
  const approvals = landing.slice(landing.indexOf('id="swappable-layers"'), landing.indexOf('id="agent-output"'))
  for (const tab of ["Slack", "Phone"]) assert.match(approvals, new RegExp(`data-tab-for="[a-z]+"[^>]*>${tab.replace(/[()]/g, "\\$&")}<`), tab)
  assert.match(approvals, /Ship it\?[^]*?>Approve<[^]*?>Reject</, "Slack shows the real Approve and Reject buttons")
  assert.doesNotMatch(approvals, /GitHub Actions|\.github\/|github\.com/, "approvals have no GitHub equivalent")
  // Every number is drawn as a bar.
  const stats = [...landing.matchAll(/<a class="stat"[^]*?<\/a>/g), ...homepage.matchAll(/<ul class="stats"[^]*?<\/ul>/g)]
  for (const [html] of stats) for (const card of html.split(/<li>|<a class="stat"/).slice(1)) assert.match(card, /class="bars"/, card.slice(0, 120))
  // Every real-world example links its proof: a run, the commit, the results file. The
  // dogfood slot holds no numbers until its host runs are green.
  for (const id of ["vite-app", "effect-case"]) {
    const block = landing.slice(landing.indexOf(`id="${id}"`), landing.indexOf("</section>", landing.indexOf(`id="${id}"`)))
    assert.match(block, /class="proofs"[^]*?\/commit\/[0-9a-f]{40}[^]*?Results file/, `${id} links its proof`)
  }
  const dogfood = landing.slice(landing.indexOf('id="dogfood"'), landing.indexOf("</section>", landing.indexOf('id="dogfood"')))
  assert.doesNotMatch(dogfood, /\d+(\.\d+)?\s*(%|s\b|min)/, "no dogfood numbers before green host runs")
  for (const cut of ["under-the-hood", "how-it-works", "concurrent", "effect-week-intro", "fast", "never-runs"]) assert.doesNotMatch(landing, new RegExp(`id="${cut}"`), `${cut} was cut`)
})

// Docs pages that still mention Wrangler (2026-12-21), to be rewritten for cf. Remove a
// page from this list when it is; never add one.
const wranglerPages = ["apps/effect-ci/index.html", "apps/effect-ci/self-host/index.html", "apps/github-actions-runner/oidc/index.html", "examples/cloudflare-toolchain/index.html", "examples/containerless-site/index.html", "examples/coverage/index.html", "examples/docker-in-docker/index.html", "examples/dynamic-worker-checks/index.html", "examples/github/index.html", "examples/index.html", "examples/matrix/index.html", "examples/oidc-cf/index.html", "examples/oidc-wrangler/index.html", "examples/secret-outbound/index.html", "examples/test-splitting/index.html", "examples/timing-aware-splitting/index.html", "examples/turbo-distributed/index.html", "examples/vite-react-cloudflare/index.html", "examples/workers-deploy/index.html", "packages/flue-cloudflare-config/index.html"]

test("Wrangler is dead: never on the landing page, and no new docs page mentions it", () => {
  assert.doesNotMatch(homepage, /wrangler/i, "deploys use cf deploy")
  // Pages that still mention it, to be rewritten; this list only shrinks.
  const allowed = new Set(wranglerPages)
  const pages = readdirSync(output, { recursive: true }).filter(file => String(file).endsWith("index.html"))
  // The page's own content, not the sidebar.
  const main = (html) => (html.match(/<main[^]*?<\/main>/)?.[0] ?? "").replace(/<script[^]*?<\/script>/g, "")
  const mentions = pages.filter(file => /wrangler/i.test(main(readFileSync(resolve(output, String(file)), "utf8"))))
  for (const file of mentions) assert.ok(allowed.has(String(file)), `${file} mentions Wrangler: use cf (agent symptom: deploy docs still say wrangler)`)
})
