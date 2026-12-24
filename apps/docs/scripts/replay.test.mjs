import assert from "node:assert/strict"
import test from "node:test"
import { loaded, withHomepage } from "./browser.mjs"

// Clicks every replay button of the built homepage in a real browser. Reading the HTML can't tell a
// button that works from one that lost its code. The page's clock moves only when the test says so (browser.mjs).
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
    // Away from the timelines, where the mouse scrubs; then a window that comes into sight may start by itself.
    await page.mouse.move(0, 0)
    await button.scrollIntoViewIfNeeded()
    await page.evaluate(async () => { await clock.frames(2); await clock.step(0) })
    const name = `${when}: ${await button.evaluate(element => (element.closest("[data-replay]") ?? element).getAttribute("aria-label"))}`
    assert.match(await button.getAttribute("aria-label"), /^Replay/, `${name}: it only ever replays`)
    await button.click()
    const start = await state(button)
    assert.ok(start.running && start.left > 0, `${name}: starts over`)
    for (let step = 0, left = start.left; left >= start.left; step++) {
      assert.ok(step < 20, `${name}: nothing moves in the 10 seconds after a click`)
      await page.evaluate(() => clock.step(500))
      left = (await state(button)).left
    }
    // A window in sight has started by itself, so all of that is true with a dead button too. Only a live one starts it over.
    await button.click()
    assert.deepEqual(await state(button), start, `${name}: a second click starts it over`)
  }
}

test("every replay button works, also after coming back from another page", { timeout: 120_000 }, t => withHomepage(t, async load => {
  const page = await load(1280, 800)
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
    const answered = await demo.evaluate(async demo => { for (let i = 0; i < 120 && !demo.dataset.answered; i++) await clock.step(500); return demo.dataset.answered })
    assert.equal(answered, "yes", "the pointer answers within a minute")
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
    await page.evaluate(() => clock.frames(2))
    const room = await page.locator(`#${id} .chat.body`).evaluate(chat => { const said = [...chat.querySelectorAll(".turn:not([hidden], [data-pending]) .said")].at(-1).getBoundingClientRect(), box = chat.getBoundingClientRect(); return { below: box.bottom - said.bottom, above: said.top - box.top } })
    assert.ok(room.below >= 0 && room.below < 30 && room.above >= 0, `${id} at ${value}: the newest message is whole, at the bottom (${JSON.stringify(room)})`)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await clickAll(page, "first load")
  // The site swaps pages without a reload: this is what left the buttons dead.
  await page.locator('.end a[href="/walkthrough/"]').click()
  await page.waitForURL("**/walkthrough/")
  await loaded(page, 2)
  await page.goBack()
  await loaded(page, 3)
  await clickAll(page, "after coming back")
  assert.deepEqual(page.errors, [])
}))
