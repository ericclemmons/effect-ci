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
  const replayEnd = homepage.indexOf('id="never-runs"')
  const table = homepage.indexOf('id="how-it-beats-github-actions"')
  assert.ok(homepage.indexOf('id="run-replay"') < table && table < replayEnd, "the table sits between the replay and the first chapter")
  assert.match(homepage.slice(table, replayEnd), /<table>[^]*?Merge commits[^]*?Credentials/)
  const walkthrough = readFileSync(resolve(output, "walkthrough/index.html"), "utf8")
  assert.doesNotMatch(walkthrough, /id="effect-ci-vs-github-actions"/)
  assert.doesNotMatch(walkthrough.slice(walkthrough.indexOf('<h1')), /GitHub Actions/)
})

test("the homepage is a landing page: prototype banner, then each value proposition with its proof and sourced numbers", () => {
  const landing = homepage.slice(homepage.indexOf('class="landing"'))
  assert.match(landing, /Prototype[^]*?Effect Days[^]*?December 2026/, "the prototype banner leads")
  assert.ok(landing.indexOf("Effect Days") < landing.indexOf('id="run-replay"'), "the banner comes before the replay")
  // Every section names one differentiator and shows it running: a terminal, a graph or code.
  const sections = [...landing.matchAll(/<section class="feature[^"]*" id="([^"]+)"[^]*?(?=<section class="feature|<section class="end"|<h2 class="landing-chapter")/g)]
  assert.ok(sections.length >= 13, `${sections.length} sections`)
  for (const [html, id] of sections) assert.match(html, /class="term"|class="graph"|astro-code/, `${id} shows its proof`)
  // Every number links to where it was measured.
  for (const [, href] of landing.matchAll(/<a class="stat" href="([^"]+)"/g)) {
    const url = new URL(href, "https://docs.example")
    if (href.startsWith("#")) { assert.ok(homepage.includes(`id="${href.slice(1)}"`), href); continue }
    if (url.hostname !== "docs.example") continue
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), href)
  }
  assert.doesNotMatch(landing, /artifacts-ci|id="lineage"/i, "no lineage section")
  // Every number is drawn as a bar.
  const stats = [...landing.matchAll(/<a class="stat"[^]*?<\/a>/g), ...homepage.matchAll(/<ul class="stats"[^]*?<\/ul>/g)]
  for (const [html] of stats) for (const card of html.split(/<li>|<a class="stat"/).slice(1)) assert.match(card, /class="bars"/, card.slice(0, 120))
  for (const cut of ["under-the-hood", "how-it-works", "concurrent", "effect-week-intro"]) assert.doesNotMatch(landing, new RegExp(`id="${cut}"`), `${cut} was cut`)
})
