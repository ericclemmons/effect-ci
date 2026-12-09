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

test("the homepage has a linked benefits checklist", () => {
  assert.match(homepage, /id="why-effect-ci"/)
  const checklist = homepage.match(/<ul class="checklist"[\s\S]*?<\/ul>/)?.[0]
  assert.ok(checklist)
  assert.equal([...checklist.matchAll(/<li[ >]/g)].length, 5)
  for (const [, href] of checklist.matchAll(/href="([^"]+)"/g)) {
    const url = new URL(href, "https://docs.example")
    const page = readFileSync(resolve(output, `.${url.pathname}`, "index.html"), "utf8")
    if (url.hash) assert.ok(page.includes(`id="${url.hash.slice(1)}"`), href)
  }
})
