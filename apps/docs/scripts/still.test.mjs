import assert from "node:assert/strict"
import test from "node:test"
import { open, serve, withoutX } from "./browser.mjs"

// Plays every animation of the built homepage and watches the page around it (Eric, 2026-12-23: the page jumped up by a
// line while a window played). A window scrolls inside its own panes only: the page's scroll position, its height and
// the window's own never change. Each is played at four places on the screen, on a desktop and a phone, four times as fast.
test("the page stands still while its animations play", { timeout: 400_000 }, async t => {
  const browser = await open()
  if (!browser) return process.env.GITHUB_ACTIONS ? assert.fail("this runner has no browser") : t.skip("no browser here")
  const server = process.env.STILL_URL ? undefined : await serve(), url = process.env.STILL_URL ?? `http://127.0.0.1:${server.address().port}/`
  const load = async ([width, height]) => {
    const page = await (await browser.newContext({ viewport: { width, height } })).newPage()
    await withoutX(page)
    await page.addInitScript(() => {
      const now = performance.now.bind(performance), frame = requestAnimationFrame.bind(window)
      performance.now = () => now() * 4
      window.requestAnimationFrame = next => frame(time => next(time * 4))
      window.realFrame = frame
    })
    await page.goto(url)
    await page.addStyleTag({ content: "html { scroll-behavior: auto !important }" })
    return page
  }
  try {
    const roots = "[data-play], .wow", jobs = [], moved = []
    for (const size of [[1280, 800], [390, 844]]) {
      const page = await load(size)
      for (let i = await page.locator(roots).count(); i--;) jobs.push([size, i])
      await page.context().close()
    }
    assert.ok(jobs.length >= 30, `${jobs.length} animations`)
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let job; job = jobs.pop();) {
        const [size, i] = job, page = await load(size)
        for (const share of [-0.12, 0.1, 0.35, 0.6]) {
          const seen = await page.evaluate(async ({ roots, i, share }) => {
            const root = document.querySelectorAll(roots)[i], panel = root.closest("[data-tab-panel]"), row = root.closest("details")
            if (row) row.open = true
            if (panel && (panel.hidden || panel.hasAttribute("data-off"))) document.querySelector(`[data-tab-for="${panel.dataset.tabPanel}"]`).click()
            const box = root.getBoundingClientRect(), name = root.getAttribute("aria-label") ?? root.closest("section, [id]")?.id ?? root.className
            if (!box.height) return { name, hidden: true }
            scrollTo(0, scrollY + box.top + box.height * share)
            await new Promise(done => setTimeout(done, 500))
            const where = () => [scrollY, document.documentElement.scrollHeight, root.offsetHeight], before = where(), button = root.querySelector("[data-replay-btn]"), changes = []
            button.click()
            for (const start = performance.now(); ;) {
              await new Promise(done => realFrame(done))
              const now = where(), time = Math.round(performance.now() - start)
              if (now.some((n, i) => n !== before[i]) && changes.length < 5) changes.push(`${time} ms: scroll ${now[0] - before[0]}, page ${now[1] - before[1]}, window ${now[2] - before[2]}`)
              const live = root.classList.contains("playing") || root.querySelector('[data-live="true"]')
              if (time > 3000 && !live || time > 90_000) return { name, changes }
            }
          }, { roots, i, share })
          if (seen.hidden) moved.push(`${size[0]} ${seen.name}: not on the page`)
          else if (seen.changes.length) moved.push(`${size[0]} ${seen.name} at ${share}: ${seen.changes.join("; ")}`)
        }
        await page.context().close()
      }
    }))
    assert.deepEqual(moved, [])
  } finally { await browser.close(); server?.close() }
})

// The row of features is the page's navigation: a link lands with its heading in sight under the bar and starts its section's
// first animation, the row says where you are, and only its own sideways scroll moves with it.
test("the row of features leads to its sections and never moves the page", { timeout: 240_000 }, async t => {
  const browser = await open()
  if (!browser) return process.env.GITHUB_ACTIONS ? assert.fail("this runner has no browser") : t.skip("no browser here")
  const server = process.env.STILL_URL ? undefined : await serve(), url = process.env.STILL_URL ?? `http://127.0.0.1:${server.address().port}/`
  try {
    for (const [width, height] of [[1280, 800], [1440, 900], [1280, 1000], [390, 844]]) {
      const page = await (await browser.newContext({ viewport: { width, height } })).newPage()
      await withoutX(page)
      await page.goto(url)
      await page.addStyleTag({ content: "html { scroll-behavior: auto !important }" })
      if (width === 1280) {
        const heading = await page.locator(".hero h1").boundingBox()
        assert.ok(heading.y + heading.height <= height, `the hero's heading is on a laptop's first screen (${heading.y + heading.height})`)
        assert.ok(await page.locator("#different .row").evaluate(row => row.scrollWidth <= row.clientWidth), "every feature fits")
      }
      const size = () => page.evaluate(() => document.documentElement.scrollHeight), tall = await size(), links = page.locator("#different a")
      for (let i = 0; i < await links.count(); i++) {
        const link = links.nth(i), id = (await link.getAttribute("href")).slice(1)
        await link.evaluate(link => { link.focus({ preventScroll: true }); link.click() })
        await page.waitForTimeout(150)
        // The section's first window, if it has one, plays without another scroll.
        const plays = await link.evaluate(async link => {
          const links = [...document.querySelectorAll("#different a")], from = document.querySelector(link.hash), to = document.querySelector(links[links.indexOf(link) + 1]?.hash ?? "#projects")
          const after = (a, b) => a.contains(b) || a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
          const root = [...document.querySelectorAll(".landing [data-play], .landing [data-replay]")].find(root => after(from, root) && !after(to, root) && root.offsetParent)
          if (!root) return "nothing to play"
          // One that begins below the screen starts when a reader scrolls to it.
          const below = root.getBoundingClientRect().top > innerHeight * 0.55
          if (below) scrollBy(0, root.getBoundingClientRect().top - innerHeight * 0.4)
          for (let i = 0; i < 40; i++) {
            if (root.classList.contains("playing") || root.dataset.live === "true") return below ? "plays after a scroll" : "plays"
            // On a phone its code comes first, and it starts further down, at its chart.
            if (below && i % 4 === 3) scrollBy(0, 100)
            await new Promise(done => setTimeout(done, 50))
          }
          return `stands still at ${Math.round(root.getBoundingClientRect().top)}`
        })
        assert.equal(plays, /^(scalable|github|typescript)$/.test(id) && plays === "plays after a scroll" ? plays : "plays", `${width}x${height} ${id}: its animation`)
        if (plays === "plays after a scroll") await link.evaluate(link => link.click())
        const before = await page.evaluate(() => scrollY)
        await page.waitForTimeout(700)
        const seen = await link.evaluate((link, id) => {
          const bar = document.querySelector("#different .row").getBoundingClientRect(), heading = document.getElementById(id), title = (heading.matches("h2, h3") ? heading : heading.querySelector("h2")).getBoundingClientRect(), own = link.getBoundingClientRect()
          return { y: scrollY, gap: title.top - bar.bottom, height: bar.height, current: document.querySelector("#different [aria-current]")?.getAttribute("href"), inRow: own.left >= -1 && own.right <= innerWidth + 1, line: document.querySelector("#different .progress").offsetWidth }
        }, id)
        assert.equal(seen.y, before, `${width} ${id}: the page stands still after it landed`)
        assert.ok(seen.gap >= 0 && seen.gap < 120, `${width} ${id}: its heading is right under the bar (${seen.gap})`)
        assert.ok(seen.height < 60, `${width} ${id}: the bar is flat (${seen.height})`)
        assert.equal(seen.current, `#${id}`, `${width} ${id}: is the current one`)
        assert.ok(seen.inRow, `${width} ${id}: is in sight in the row`)
        assert.ok(seen.line > 0 || i === 0, `${width} ${id}: the line has grown`)
      }
      assert.equal(await size(), tall, `${width}: the page keeps its height when the row sticks`)
      await page.context().close()
    }
  } finally { await browser.close(); server?.close() }
})
