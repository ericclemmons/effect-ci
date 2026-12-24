import assert from "node:assert/strict"
import test from "node:test"
import { withHomepage } from "./browser.mjs"

// Plays every animation of the built homepage and watches the page around it (Eric, 2026-12-23: the page jumped up by a
// line while a window played). A window scrolls inside its own panes only: the page's scroll position, its height and
// the window's own never change, and neither does its place on the page. Each is played at two places on the screen, on a
// desktop and a phone, and measured after every moment at which something in it changes. The page's clock moves only when the
// test says so (browser.mjs).
const watch = async ({ roots, i, share }) => {
  const root = document.querySelectorAll(roots)[i], panel = root.closest("[data-tab-panel]"), row = root.closest("details")
  if (row) row.open = true
  if (panel && (panel.hidden || panel.hasAttribute("data-off"))) document.querySelector(`[data-tab-for="${panel.dataset.tabPanel}"]`).click()
  const box = root.getBoundingClientRect(), name = root.getAttribute("aria-label") ?? root.closest("section, [id]")?.id ?? root.className, changes = []
  if (!box.height) return { name, changes: ["not on the page"] }
  scrollTo(0, scrollY + box.top + box.height * share)
  // It comes into sight and may start by itself; the button starts it over.
  await clock.frames(2)
  await clock.step(0)
  // When something changes, in ms: the attributes the page's clock goes by (engine.ts). The race's are in its own seconds.
  const race = root.querySelector("[data-replay]"), unit = race ? 1000 / Number(race.dataset.pace) : 1, moments = new Set()
  for (const { dataset } of root.querySelectorAll("*"))
    for (const key of ["at", "until", "start", "end", "during", "from", "to", "next", "done", "bolt", "finish", "total"])
      for (const time of dataset[key]?.split(/[ -]/) ?? []) if (Number(time) >= 0 && time < Infinity) moments.add(Math.ceil(Number(time) * unit / 20) * 20 + 1)
  // Clocks and lines move in between.
  for (let time = 500; time < Math.max(...moments); time += 500) moments.add(time)
  const live = () => root.classList.contains("playing") || !!root.querySelector('[data-live="true"]')
  const where = () => [scrollY, document.documentElement.scrollHeight, root.offsetHeight, Math.round(root.getBoundingClientRect().top + scrollY)], before = where()
  const look = time => { const now = where(); if (now.some((n, i) => n !== before[i]) && changes.length < 5) changes.push(`${time} ms: scroll ${now[0] - before[0]}, page ${now[1] - before[1]}, window ${now[2] - before[2]}, its place ${now[3] - before[3]}`) }
  root.querySelector("[data-replay-btn]").click()
  if (!live()) return { name, changes: ["its button doesn't start it"] }
  // Every moment is laid out and measured. The browser corrects a scroll position only when it draws: every twentieth, and the last.
  let last = 0, count = 0
  const go = async time => { clock.tick(time - last); look(last = time); if (++count % 20 === 0 || !live()) { await clock.frames(2); look(time) } }
  for (const time of [...moments].sort((a, b) => a - b)) if (live()) await go(time)
  while (live() && last < 120_000) await go(last + 500)
  if (live()) changes.push("it never ends")
  return { name, changes }
}

test("the page stands still while its animations play", { timeout: 180_000 }, t => withHomepage(t, async load => {
  const roots = "[data-play], .wow", moved = []
  await Promise.all([[1280, 800], [390, 844]].map(async size => {
    // Two windows per size share its animations.
    const pages = await Promise.all([load(...size), load(...size)]), count = await pages[0].locator(roots).count()
    assert.ok(count >= 15, `${size[0]}: ${count} animations`)
    let next = 0
    await Promise.all(pages.map(async page => {
      for (let i; (i = next++) < count;) for (const share of [-0.12, 0.35]) {
        const { name, changes } = await page.evaluate(watch, { roots, i, share })
        if (changes.length) moved.push(`${size[0]} ${name} at ${share}: ${changes.join("; ")}`)
      }
      assert.deepEqual(page.errors, [])
    }))
  }))
  assert.deepEqual(moved, [])
}))

// The row of features is the page's navigation: a link lands with its heading in sight under the bar and starts its section's
// first animation, the row says where you are, and only its own sideways scroll moves with it.
const follow = async link => {
  const links = [...document.querySelectorAll("#different a")], from = document.querySelector(link.hash), to = document.querySelector(links[links.indexOf(link) + 1]?.hash ?? "#projects")
  const seen = () => {
    const bar = document.querySelector("#different .row").getBoundingClientRect(), title = (from.matches("h2, h3") ? from : from.querySelector("h2")).getBoundingClientRect(), own = link.getBoundingClientRect()
    return { y: scrollY, gap: title.top - bar.bottom, height: bar.height, current: document.querySelector("#different [aria-current]")?.getAttribute("href"), inRow: own.left >= -1 && own.right <= innerWidth + 1, line: document.querySelector("#different .progress").offsetWidth }
  }
  const go = async () => { link.focus({ preventScroll: true }); link.click(); await clock.until(() => { const { gap, current } = seen(); return gap >= 0 && gap < 120 && current === link.hash }); await clock.frames(2); await clock.step(0) }
  await go()
  // The section's first window, if it has one, plays without another scroll.
  const after = (a, b) => a.contains(b) || a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
  const root = [...document.querySelectorAll(".landing [data-play], .landing [data-replay]")].find(root => after(from, root) && !after(to, root) && root.offsetParent)
  let plays = "nothing to play"
  if (root) {
    // One that begins below the screen starts when a reader scrolls to it.
    const top = root.getBoundingClientRect().top, below = top > innerHeight * 0.55, live = () => root.classList.contains("playing") || root.dataset.live === "true"
    if (below) scrollBy(0, top - innerHeight * 0.4)
    // On a phone its code comes first, and it starts further down, at its chart.
    for (let i = 0; i < 40 && !live(); i++) { if (below && i % 4 === 3) scrollBy(0, 100); await clock.frames(1); await clock.step(0) }
    plays = !live() ? `stands still at ${Math.round(root.getBoundingClientRect().top)}` : below ? "plays after a scroll" : "plays"
    if (below) await go()
  }
  const landed = scrollY
  for (let i = 0; i < 7; i++) await clock.step(100)
  return { plays, landed, ...seen() }
}
test("the row of features leads to its sections and never moves the page", { timeout: 120_000 }, t => withHomepage(t, load =>
  Promise.all([[1280, 800], [1440, 900], [1280, 1000], [390, 844]].map(async ([width, height]) => {
    const page = await load(width, height)
    if (width === 1280) {
      const heading = await page.locator(".hero h1").boundingBox()
      assert.ok(heading.y + heading.height <= height, `the hero's heading is on a laptop's first screen (${heading.y + heading.height})`)
      assert.ok(await page.locator("#different .row").evaluate(row => row.scrollWidth <= row.clientWidth), "every feature fits")
    }
    const size = () => page.evaluate(() => document.documentElement.scrollHeight), tall = await size(), links = page.locator("#different a")
    for (let i = 0; i < await links.count(); i++) {
      const link = links.nth(i), id = (await link.getAttribute("href")).slice(1), seen = await link.evaluate(follow), { plays } = seen
      assert.equal(plays, /^(scalable|github|typescript)$/.test(id) && plays === "plays after a scroll" ? plays : "plays", `${width}x${height} ${id}: its animation`)
      assert.equal(seen.y, seen.landed, `${width} ${id}: the page stands still after it landed`)
      assert.ok(seen.gap >= 0 && seen.gap < 120, `${width} ${id}: its heading is right under the bar (${seen.gap})`)
      assert.ok(seen.height < 60, `${width} ${id}: the bar is flat (${seen.height})`)
      assert.equal(seen.current, `#${id}`, `${width} ${id}: is the current one`)
      assert.ok(seen.inRow, `${width} ${id}: is in sight in the row`)
      assert.ok(seen.line > 0 || i === 0, `${width} ${id}: the line has grown`)
    }
    assert.equal(await size(), tall, `${width}: the page keeps its height when the row sticks`)
    assert.deepEqual(page.errors, [])
  }))))
