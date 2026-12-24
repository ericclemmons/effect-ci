import assert from "node:assert/strict"
import test from "node:test"
import { open, serve, withoutX } from "./browser.mjs"

// Clicks every replay button of the built homepage in a real browser. Reading the HTML can't tell a
// button that works from one that lost its code. GitHub's runners have Chrome; elsewhere, without a
// browser, the test says so and is skipped.
/** Where a window's clock is: how much hasn't happened yet, and whether it runs. */
const state = button => button.evaluate(element => {
  const replay = element.closest("[data-replay]")
  if (replay) return { left: Number(replay.querySelector("[data-scrub]").max) - Number(replay.querySelector("[data-scrub]").value), running: replay.dataset.live === "true" }
  const root = element.closest("[data-play]")
  return { left: [...root.querySelectorAll("[data-start][data-end]")].reduce((sum, bar) => sum + 1 - Number(bar.style.getPropertyValue("--p")), root.querySelectorAll("[data-pending]").length), running: root.classList.contains("playing") }
})
const clickAll = async (page, when) => {
  await page.evaluate(() => { for (const row of document.querySelectorAll("details")) row.open = true })
  const buttons = page.locator("[data-replay-btn]"), count = await buttons.count()
  assert.ok(count >= 15, `${when}: found ${count} replay buttons`)
  for (let i = 0; i < count; i++) {
    const button = buttons.nth(i)
    const tab = await button.evaluate(element => element.closest("[data-tab-panel][hidden]")?.dataset.tabPanel)
    if (tab) await page.locator(`[data-tab-for="${tab}"]`).click()
    // Away from the timelines, where the mouse scrubs; then time for a window that starts by itself.
    await page.mouse.move(0, 0)
    await button.scrollIntoViewIfNeeded()
    await page.waitForTimeout(400)
    const name = `${when}: ${await button.evaluate(element => (element.closest("[data-replay]") ?? element).getAttribute("aria-label"))}`
    assert.match(await button.getAttribute("aria-label"), /^Replay/, `${name}: it only ever replays`)
    await button.click()
    const start = await state(button)
    assert.ok(start.running && start.left > 0, `${name}: starts over`)
    await page.waitForFunction(({ i, left }) => {
      const element = document.querySelectorAll("[data-replay-btn]")[i], replay = element.closest("[data-replay]")
      const root = element.closest("[data-play]")
      const now = replay ? Number(replay.querySelector("[data-scrub]").max) - Number(replay.querySelector("[data-scrub]").value) : [...root.querySelectorAll("[data-start][data-end]")].reduce((sum, bar) => sum + 1 - Number(bar.style.getPropertyValue("--p")), root.querySelectorAll("[data-pending]").length)
      return now < left
    }, { i, left: start.left }, { timeout: 10_000 }).catch(() => assert.fail(`${name}: nothing moves after a click`))
  }
}

test("every replay button works, also after coming back from another page", { timeout: 180_000 }, async t => {
  const browser = await open()
  if (!browser) return process.env.GITHUB_ACTIONS ? assert.fail("this runner has no browser") : t.skip("no browser here")
  const server = await serve()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } }), errors = []
    await withoutX(page)
    page.on("pageerror", error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    const race = page.locator(".wow [data-replay]")
    assert.equal(await race.locator("[data-scrub]").first().inputValue(), "0", "the race waits until it is seen")
    // Eric, 2026-12-23: a commit's dot is full the moment its `git commit` line shows, not before, and the
    // line to the next dot fills while that push runs.
    for (const side of ["effect", "github"]) for (let i = 0; i < 4; i++) {
      const dots = await race.evaluate((root, { side, i }) => {
        const term = root.querySelector(`.term[data-side="${side}"]`), run = term.querySelectorAll(".run")[i], commit = run ?? [...term.querySelectorAll(".ln")].filter(line => /git commit|ci merge/.test(line.textContent))[i]
        const scrub = root.querySelector("[data-scrub]"), at = Number(run ? run.dataset.from : commit.dataset.at), rail = term.querySelectorAll(".fill")[i]
        const seen = time => { scrub.value = String(time); scrub.dispatchEvent(new Event("input")); return { dots: term.querySelectorAll("[data-done-step]").length, line: run ? run.dataset.gh !== "queued" : !commit.hidden, rail: Number(rail.style.getPropertyValue("--p")) } }
        return { before: at ? seen(at - 0.02) : undefined, then: seen(at + 0.01), halfway: seen((Number(rail.dataset.start) + Number(rail.dataset.end)) / 2) }
      }, { side, i })
      // GitHub's run shows once `git push` has returned; its commit was made before that.
      if (dots.before) assert.deepEqual([dots.before.dots, dots.before.line], [side === "github" ? i + 1 : i, false], `${side}: commit ${i + 1} isn't there yet`)
      assert.deepEqual([dots.then.dots, dots.then.line], [i + 1, true], `${side}: commit ${i + 1} fills its dot with its line`)
      assert.ok(Math.abs(dots.halfway.rail - 0.5) < 0.05, `${side}: the line after commit ${i + 1} fills while its push runs`)
    }
    // The approval card: the demo's pointer answers it by itself, and a reader may be first.
    const demo = page.locator("#agents [data-press]")
    if (await demo.count()) {
      await demo.scrollIntoViewIfNeeded()
      await demo.locator('[data-answer="no"]').evaluate(button => button.click())
      assert.equal(await demo.getAttribute("data-answered"), "no", "a reader may answer first")
      await demo.locator("[data-replay-btn]").click()
      assert.equal(await demo.getAttribute("data-answered"), null, "replay asks again")
      await page.waitForFunction(() => document.querySelector("#agents [data-press]").dataset.answered === "yes", undefined, { timeout: 60_000 })
    }
    // The steps are the window's timeline: the mouse on them shows that moment, and then it goes on.
    const steps = page.locator("#agents [data-track]")
    await steps.scrollIntoViewIfNeeded()
    const track = await steps.boundingBox(), begun = () => page.locator("#agents .track-steps li[data-at]:not([data-pending])").count()
    const total = await page.locator("#agents .track-steps li[data-at]").count()
    await page.mouse.move(track.x + 4, track.y + track.height / 2)
    assert.equal(await begun(), 1, "the start of the track is the first step")
    await page.mouse.move(track.x + track.width - 4, track.y + track.height / 2)
    assert.equal(await begun(), total, "its end is the last one")
    // On a phone the track leaves the replay button free. A chat stands at its bottom edge, its newest message whole.
    await page.mouse.move(0, 0)
    await page.setViewportSize({ width: 390, height: 900 })
    await page.locator("#agents [data-replay-btn]").click({ timeout: 5_000 })
    for (const id of ["agents", "profile-story"]) for (const value of ["0", "600", "1000", "300"]) {
      await page.locator(`#${id} [data-track]`).evaluate((track, value) => { track.value = value; track.dispatchEvent(new Event("input")) }, value)
      await page.waitForTimeout(500)
      const room = await page.locator(`#${id} .chat.body`).evaluate(chat => { const said = [...chat.querySelectorAll(".turn:not([hidden], [data-pending]) .said")].at(-1).getBoundingClientRect(), box = chat.getBoundingClientRect(); return { below: box.bottom - said.bottom, above: said.top - box.top } })
      assert.ok(room.below >= 0 && room.below < 30 && room.above >= 0, `${id} at ${value}: the newest message is whole, at the bottom (${JSON.stringify(room)})`)
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    await clickAll(page, "first load")
    // The site swaps pages without a reload: this is what left the buttons dead.
    await page.locator('.end a[href="/walkthrough/"]').click()
    await page.waitForURL("**/walkthrough/")
    await page.goBack()
    await page.locator("#race").waitFor()
    await clickAll(page, "after coming back")
    assert.deepEqual(errors, [])
  } finally { await browser.close(); server.close() }
})
