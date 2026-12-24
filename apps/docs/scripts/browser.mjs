import assert from "node:assert/strict"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, resolve } from "node:path"
import { chromium } from "playwright-core"

// The built site on a port of its own, and a browser to look at it. The banner's post stays the page's own quote: no test asks X.
export const withoutX = page => page.route(/twitter\.com|x\.com|twimg\.com/, route => route.abort())
const dist = resolve(import.meta.dirname, "../dist")
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" }
export const serve = () => new Promise(done => {
  const server = createServer((request, response) => {
    let file = join(dist, decodeURIComponent(new URL(request.url, "http://x").pathname))
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html")
    if (!file.startsWith(dist) || !existsSync(file)) return response.writeHead(404).end()
    response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file))
  }).listen(0, "127.0.0.1", () => done(server))
})
export const open = async () => {
  for (const options of [{ channel: "chrome" }, { executablePath: process.env.DOCS_BROWSER }, {}]) {
    if ("executablePath" in options && !options.executablePath) continue
    try { return await chromium.launch(options) } catch {}
  }
}

// The page's animations run on `performance.now` and `requestAnimationFrame`. In a test page both stand still until the test
// moves them (`clock.step`), so a scene of a minute takes as long as its steps take to compute, and a slow machine can't miss one.
// What the browser animates by itself lands at once, and so does every scroll. All of it is here: the page knows nothing of it.
const hold = () => {
  let now = performance.now(), id = 0
  const asked = new Map(), frame = window.requestAnimationFrame.bind(window), scrollTo = Element.prototype.scrollTo
  performance.now = () => now
  window.requestAnimationFrame = next => (asked.set(++id, next), id)
  window.cancelAnimationFrame = id => { asked.delete(id) }
  Element.prototype.scrollTo = function (...to) { return scrollTo.apply(this, to.length === 1 ? [{ ...to[0], behavior: "instant" }] : to) }
  const sheet = new CSSStyleSheet()
  sheet.replaceSync("html { scroll-behavior: auto !important } *, ::before, ::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important }")
  document.adoptedStyleSheets = [sheet]
  const clock = window.clock = {
    /** Real frames, for what the browser itself does: layout, scrolling, what is in sight. */
    async frames(count) { while (count--) await new Promise(done => frame(done)) },
    /** What the page does in its next frame, `ms` later. */
    tick(ms) {
      now += ms
      const due = [...asked.values()]
      asked.clear()
      for (const next of due) next(now)
    },
    /** The same, and the browser draws it. */
    async step(ms) { clock.tick(ms); await clock.frames(1) },
    /** Frames in which no time passes, until it is so; false when it isn't within 5 real seconds. */
    async until(so) {
      for (const end = Date.now() + 5000; !so();) { if (Date.now() > end) return false; await clock.step(0) }
      return true
    },
  }
  window.loads = 0
  document.addEventListener("astro:page-load", () => { window.loads++ })
}

/** Runs `test` with the built homepage (or the one at STILL_URL) in a real browser: `load` opens it in a window of its own.
 *  GitHub's runners have Chrome; elsewhere, without a browser, the test says so and is skipped. */
export const withHomepage = async (t, test) => {
  const browser = await open()
  if (!browser) return process.env.GITHUB_ACTIONS ? assert.fail("this runner has no browser") : t.skip("no browser here")
  const server = process.env.STILL_URL ? undefined : await serve(), url = process.env.STILL_URL ?? `http://127.0.0.1:${server.address().port}/`
  const load = async (width, height) => {
    const page = await (await browser.newContext({ viewport: { width, height } })).newPage()
    await withoutX(page)
    await page.addInitScript(hold)
    page.errors = []
    page.on("pageerror", error => page.errors.push(error.message))
    await page.goto(url)
    await loaded(page, 1)
    return page
  }
  try { await test(load) } finally { await browser.close(); server?.close() }
}
/** The page is there and its buttons have their code; the site swaps pages without a reload, and counts on. */
export const loaded = (page, count) => page.waitForFunction(count => window.loads >= count, count, { polling: 20 })
