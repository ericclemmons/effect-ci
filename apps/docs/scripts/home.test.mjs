import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")
const replay = JSON.parse(readFileSync(resolve(import.meta.dirname, "../src/run-replay.json"), "utf8"))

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

test("How it works and Why Effect CI show files and terminal output in tabs", () => {
  const text = html => html.replace(/<[^>]*>/g, "")
  const how = homepage.slice(homepage.indexOf('id="how-it-works"'), homepage.indexOf('id="why-effect-ci"'))
  for (const label of ["package.json", "vite.config.ts", ".cloudflare/ci/workflow.ts"]) assert.ok(how.includes(`data-nb-tab-label="${label}"`), label)
  assert.match(text(how), /CI plan: node-pnpm\/build/)
  const why = homepage.slice(homepage.indexOf('id="why-effect-ci"'))
  const tabs = why.slice(0, why.indexOf("</section>"))
  assert.equal([...tabs.matchAll(/data-nb-tab-label="/g)].length, 5)
  assert.match(text(tabs), /cache hit, replaying/)
  assert.match(text(tabs), /These files already passed in/)
  for (const [, href] of tabs.matchAll(/href="(\/[^"]+)"/g)) {
    const url = new URL(href, "https://docs.example")
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), href)
  }
})
