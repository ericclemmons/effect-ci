import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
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
  assert.match(homepage, /\$ effect-ci push/)
  assert.match(homepage, /These files already passed in/)
  assert.doesNotMatch(homepage, /data-node="runner"/, "the factory animation is gone")
})

test("Effect's week replays every pilot push on both sides, finished before JavaScript loads", () => {
  assert.match(homepage, /id="effect-week"/)
  const src = homepage.match(/data-week data-src="([^"]+)"/)?.[1]
  assert.ok(src && existsSync(resolve(output, src.replace(/^\//, ""))), "the replay's data is a built asset")
  assert.equal(week.lanes.length, 21)
  for (const side of ["github", "effect"]) {
    const { runs, totals } = week[side]
    assert.equal(runs.filter(run => run.kind === "push").length, totals.pushes)
    assert.equal(runs.filter(run => run.kind === "merge").length, totals.merges)
    assert.ok(runs.every((run, i) => i === 0 || run.push >= runs[i - 1].push), `${side} runs are in push order`)
    assert.match(homepage, new RegExp(`data-side="${side}"[^]*?<dd[^>]*>${totals.runnerMinutes.toLocaleString("en-US")}</dd>`), `${side} counters are rendered finished`)
  }
  // GitHub's half is measured: its runs and pushes are the same commits Effect CI's half replays.
  assert.deepEqual(week.effect.runs.map(run => run.sha), week.github.runs.map(run => run.sha))
  assert.equal(week.effect.totals.mainVerified, week.effect.totals.merges, "the merge queue verifies every merge before it lands")
  assert.ok(!week.effect.runs.some(run => run.kind === "merge" && run.jobs.some(job => job[4] === "c")), "main is never cancelled")
  if (week.predictions === "pending") assert.match(homepage, /prediction pending/)
  else assert.doesNotMatch(homepage, /prediction pending/i)
  assert.match(homepage, /href="\/examples\/effect-replay\/"/)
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
    const panel = homepage.match(new RegExp(`id="replay-${scene.id}"[^]*?class="row axis"`))?.[0]
    assert.ok(panel, scene.id)
    const steps = [...panel.matchAll(/data-step="(\w+)"/g)].map(([, key]) => key)
    assert.deepEqual(steps, ["push", "wait", "setup", "install", "checks", "wrapup"], `${scene.id} has the same steps on both sides`)
    // Every GitHub phase is a step with its real duration.
    for (const phase of scene.github.phases) assert.ok(steps.includes(phase.key), `${scene.id} github ${phase.key}`)
    if (scene.effect.phases.some(phase => phase.key === "install")) assert.match(panel, /warm snapshot/)
    else assert.match(panel, /check reuse by tree: these files already passed in \w{7}/)
    assert.match(panel, /waiting for a runner VM/)
  }
})

test("How it beats GitHub Actions follows the replay; the walkthrough stays on Effect CI", () => {
  const replayEnd = homepage.indexOf('id="effect-week"')
  const table = homepage.indexOf('id="how-it-beats-github-actions"')
  assert.ok(homepage.indexOf('id="run-replay"') < table && table < replayEnd, "the table sits between the replay and Effect's week")
  assert.match(homepage.slice(table, replayEnd), /<table>[^]*?Merge commits[^]*?Credentials/)
  const walkthrough = readFileSync(resolve(output, "walkthrough/index.html"), "utf8")
  assert.doesNotMatch(walkthrough, /id="effect-ci-vs-github-actions"/)
  assert.doesNotMatch(walkthrough.slice(walkthrough.indexOf('<h1')), /GitHub Actions/)
})

test("How it works and Why Effect CI show files and terminal output in tabs", () => {
  const text = html => html.replace(/<[^>]*>/g, "")
  const how = homepage.slice(homepage.indexOf('id="how-it-works"'), homepage.indexOf('id="why-effect-ci"'))
  for (const label of ["package.json", "vite.config.ts", ".agents/ci.ts"]) assert.ok(how.includes(`data-nb-tab-label="${label}"`), label)
  assert.match(text(how), /CI plan: node-pnpm\/build/)
  const why = homepage.slice(homepage.indexOf('id="why-effect-ci"'))
  const tabs = why.slice(0, why.indexOf("</section>"))
  assert.equal([...tabs.matchAll(/data-nb-tab-label="/g)].length, 5)
  assert.match(text(tabs), /⚡ cached/)
  assert.match(text(tabs), /These files already passed in/)
  for (const [, href] of tabs.matchAll(/href="(\/[^"]+)"/g)) {
    const url = new URL(href, "https://docs.example")
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), href)
  }
})

test("the homepage is a landing page: prototype banner, then each value proposition with its proof and sourced numbers", () => {
  const landing = homepage.slice(homepage.indexOf('class="landing"'))
  assert.match(landing, /Prototype[^]*?Effect Days[^]*?December 2026/, "the prototype banner leads")
  assert.ok(landing.indexOf("Effect Days") < landing.indexOf('id="run-replay"'), "the banner comes before the replay")
  // Every section names one differentiator and shows it running: a terminal, a graph or code.
  const sections = [...landing.matchAll(/<section class="feature[^"]*" id="([^"]+)"[^]*?(?=<section class="feature|<section class="end")/g)]
  assert.ok(sections.length >= 14, `${sections.length} sections`)
  for (const [html, id] of sections) assert.match(html, /class="term"|class="graph"|astro-code|id="effect-week"/, `${id} shows its proof`)
  // Every number links to where it was measured.
  for (const [, href] of landing.matchAll(/<a class="stat" href="([^"]+)"/g)) {
    const url = new URL(href, "https://docs.example")
    if (href.startsWith("#")) { assert.ok(homepage.includes(`id="${href.slice(1)}"`), href); continue }
    if (url.hostname !== "docs.example") continue
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), href)
  }
  // The lineage is dated, oldest first.
  assert.match(landing, /Apr 2026[^]*?artifacts-ci[^]*?Sep 2026[^]*?effect-ci/)
})
