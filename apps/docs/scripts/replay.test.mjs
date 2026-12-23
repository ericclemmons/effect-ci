import assert from "node:assert/strict"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, resolve } from "node:path"
import test from "node:test"
import { chromium } from "playwright-core"

// Clicks every replay button of the built homepage in a real browser. Reading the HTML can't tell a
// button that works from one that lost its code. GitHub's runners have Chrome; elsewhere, without a
// browser, the test says so and is skipped.
const dist = resolve(import.meta.dirname, "../dist")
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" }
const serve = () => new Promise(done => {
  const server = createServer((request, response) => {
    let file = join(dist, decodeURIComponent(new URL(request.url, "http://x").pathname))
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html")
    if (!file.startsWith(dist) || !existsSync(file)) return response.writeHead(404).end()
    response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file))
  }).listen(0, "127.0.0.1", () => done(server))
})
const open = async () => {
  for (const options of [{ channel: "chrome" }, { executablePath: process.env.DOCS_BROWSER }, {}]) {
    if ("executablePath" in options && !options.executablePath) continue
    try { return await chromium.launch(options) } catch {}
  }
}

/** Where a window's clock is: how much hasn't happened yet, and whether it runs. */
const state = button => button.evaluate(element => {
  const replay = element.closest("[data-replay]")
  if (replay) return { left: Number(replay.querySelector("[data-scrub]").max) - Number(replay.querySelector("[data-scrub]").value), running: replay.dataset.live === "true" }
  const root = element.closest("[data-play]")
  return { left: root.querySelectorAll("[data-pending]").length, running: root.classList.contains("playing") }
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
    // Eric's timeline has one button for pause, play and replay: let it stop first, wherever it is.
    if (await button.evaluate(element => !!element.closest("[data-replay]"))) {
      if (!(await state(button)).running) await button.click()
      const from = await state(button)
      assert.ok(from.running, `${name}: play runs`)
      await button.click()
      assert.ok(!(await state(button)).running, `${name}: pause stops`)
      await button.evaluate(element => { const scrub = element.closest("[data-replay]").querySelector("[data-scrub]"); scrub.value = scrub.max; scrub.dispatchEvent(new Event("input")) })
      assert.equal(await button.textContent(), "Replay", `${name}: at the end it replays`)
    }
    await button.click()
    const start = await state(button)
    assert.ok(start.running && start.left > 0, `${name}: starts over`)
    await page.waitForFunction(({ i, left }) => {
      const element = document.querySelectorAll("[data-replay-btn]")[i], replay = element.closest("[data-replay]")
      const now = replay ? Number(replay.querySelector("[data-scrub]").max) - Number(replay.querySelector("[data-scrub]").value) : element.closest("[data-play]").querySelectorAll("[data-pending]").length
      return now < left
    }, { i, left: start.left }, { timeout: 5_000 }).catch(() => assert.fail(`${name}: nothing moves after a click`))
  }
}

test("every replay button works, also after coming back from another page", { timeout: 180_000 }, async t => {
  const browser = await open()
  if (!browser) return process.env.GITHUB_ACTIONS ? assert.fail("this runner has no browser") : t.skip("no browser here")
  const server = await serve()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } }), errors = []
    page.on("pageerror", error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    const race = page.locator("#race [data-replay]")
    assert.equal(await race.locator("[data-scrub]").first().inputValue(), "0", "the race waits until it is seen")
    await clickAll(page, "first load")
    // The site swaps pages without a reload: this is what left the buttons dead.
    await page.locator('.end a[href="/examples/features/"]').click()
    await page.waitForURL("**/examples/features/")
    await page.goBack()
    await page.locator("#race").waitFor()
    await clickAll(page, "after coming back")
    assert.deepEqual(errors, [])
  } finally { await browser.close(); server.close() }
})
