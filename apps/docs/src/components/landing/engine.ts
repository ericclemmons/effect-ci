// The one replay clock behind every terminal and timeline (play.client.ts).
// `paint(root, t)` shows the world at `t` ms:
//   [data-at]                → hidden (data-pending) until t ≥ at, and again from data-until
//   [data-clock]             → a side's clock in real seconds: data-clock is its total, data-speed the replay's
//   [data-start][data-end]   → --p, 0..1, how far a timeline segment has run; with [data-ease] it starts fast and slows down
//                              before it lands: what travels, never a timeline of real time
//   [data-during]            → data-now while t is in one of its spans (`from-to`, or `from-end`), for a part that runs more than once
//   [data-head]              → a timeline's scrubber: data-head is its span, data-unit ms per second
//   [data-pane]              → a terminal pane: its newest printed line is the running one
//                              (data-current) until the pane's data-done, then its last
//                              line is the result (data-final). The pane follows its newest line.
// Server-rendered pages are already painted at the end, so nothing depends on JavaScript.
export const paint = (root: ParentNode, t: number) => {
  for (const item of root.querySelectorAll<HTMLElement>("[data-at]")) {
    const on = Number(item.dataset.at) <= t && (item.dataset.until === undefined || t < Number(item.dataset.until))
    if (on === item.hasAttribute("data-pending")) item.toggleAttribute("data-pending", !on)
  }
  for (const seg of root.querySelectorAll<HTMLElement>("[data-start][data-end]")) {
    const start = Number(seg.dataset.start), end = Number(seg.dataset.end)
    const p = Math.max(0, Math.min(1, (t - start) / (end - start || 1)))
    seg.style.setProperty("--p", String(seg.dataset.ease === undefined ? p : 1 - (1 - p) ** 3))
  }
  // Something that runs more than once: `from-to` in ms, separated by spaces.
  for (const item of root.querySelectorAll<HTMLElement>("[data-during]"))
    item.toggleAttribute("data-now", item.dataset.during!.split(" ").some(span => { const [from, to] = span.split("-"); return Number(from) <= t && (to === "end" || t < Number(to)) }))
  // A file that scrolls in its pane follows the line that is lit; when no other one is, the reader's own place stays.
  for (const pane of root.querySelectorAll<HTMLElement>("[data-follow]")) {
    const lit = [...pane.querySelectorAll<HTMLElement>("[data-now]")].filter(line => line.getClientRects().length && !line.closest("[data-pending], [data-off], [hidden]")), key = lit.map(line => line.textContent).join()
    if (!lit.length || pane.dataset.follow === key) continue
    pane.dataset.follow = key
    const box = pane.getBoundingClientRect(), first = lit[0]!.getBoundingClientRect(), last = lit.at(-1)!.getBoundingClientRect()
    if (last.bottom > box.bottom) pane.scrollTop += last.bottom - box.bottom + 16
    else if (first.top < box.top) pane.scrollTop += first.top - box.top - 16
  }
  // Every timeline's scrubber in the window stands at the same moment.
  for (const head of root.querySelectorAll<HTMLElement>("[data-head]")) {
    const now = Math.min(t, Number(head.dataset.head))
    head.style.left = `${now / Number(head.dataset.head) * 100}%`
    head.querySelector("output")!.textContent = `${(now / Number(head.dataset.unit)).toFixed(1)}s`
  }
  for (const clock of root.querySelectorAll<HTMLElement>("[data-clock]")) {
    const total = Number(clock.dataset.clock), now = Math.min(total, (t / 1000) * Number(clock.dataset.speed ?? 1))
    clock.textContent = now < 10 ? now.toFixed(1) : String(now >= total ? Math.round(now) : Math.floor(now))
    clock.toggleAttribute("data-stopped", now >= total)
  }
  paintRuns(root, t)
  for (const pane of root.querySelectorAll<HTMLElement>("[data-pane]")) paintPane(pane, t)
}

/** GitHub's runs, jobs and steps (GitHubRuns.astro): each waits, runs or is done; only the newest run is open. */
export const paintRuns = (root: ParentNode, t: number) => {
  for (const item of root.querySelectorAll<HTMLElement>("[data-gh]")) {
    const state = t < Number(item.dataset.from) ? "queued" : t < Number(item.dataset.to) ? "running" : "done"
    if (item.dataset.gh !== state) item.dataset.gh = state
    if (item.dataset.next !== undefined) item.toggleAttribute("data-closed", t >= Number(item.dataset.next))
  }
  // The newest run is always in sight.
  for (const runs of root.querySelectorAll<HTMLElement>("[data-runs]")) if (runs.scrollHeight > runs.clientHeight) runs.scrollTop = runs.scrollHeight
}

/** Where a window's story happens: its lowest terminal, timeline or graph that still fits on one screen with the window's
 *  top (its first one, when none does). A window starts when that part comes into view (Eric, 2026-12-23), not its top. One too tall
 *  for that starts when it fills almost half the screen with one of its parts in sight, so a link to its section starts it. */
const parts = "[data-pane], [data-screen], [data-runs], .timeline, .bars, [data-foot], figure.graph.bare, .railroad"
export const inView = (root: HTMLElement) => {
  const { top, bottom } = root.getBoundingClientRect(), screen = innerHeight
  const all = [...root.querySelectorAll<HTMLElement>(parts)].map(part => part.getBoundingClientRect())
    // What a pane has scrolled out of the window isn't there to be seen.
    .map(box => ({ top: box.top, bottom: Math.min(box.bottom, bottom), height: Math.min(box.bottom, bottom) - box.top })).filter(box => box.height > 0).sort((a, b) => a.bottom - b.bottom)
  const box = all.findLast(box => (box.top + box.bottom) / 2 - top <= screen) ?? all[0] ?? root.getBoundingClientRect()
  const seen = (box: { top: number; bottom: number }) => Math.min(box.bottom, screen) - Math.max(box.top, 0)
  return seen(box) >= .5 * Math.min(box.height, screen) || seen({ top, bottom }) >= .45 * screen && all.some(box => seen(box) >= Math.min(.5 * box.height, 120))
}

export const paintPane = (pane: HTMLElement, t: number) => {
  const lines = [...pane.querySelectorAll<HTMLElement>(".l:not([hidden])")]
  const shown = lines.filter(line => !line.hasAttribute("data-pending"))
  const done = t >= Number(pane.dataset.done ?? Infinity)
  const newest = shown.at(-1), body = pane.querySelector<HTMLElement>(".body")
  // A chat stands at its bottom edge by itself (Chat.astro); a new message brings a reader who scrolled up back.
  const chat = body?.hasAttribute("data-from-bottom")
  if (chat && !done && newest && !newest.hasAttribute("data-current")) body!.scrollTop = 0
  for (const line of lines) {
    line.toggleAttribute("data-current", !done && line === newest)
    line.toggleAttribute("data-final", done && line === lines.at(-1))
  }
  if (body && !chat && newest && body.scrollHeight > body.clientHeight) {
    const bottom = newest.offsetTop + newest.offsetHeight
    if (bottom > body.scrollTop + body.clientHeight || newest.offsetTop < body.scrollTop) body.scrollTop = Math.max(0, bottom - body.clientHeight + 12)
  }
}

/** When everything shown in `root` has happened, in ms. */
export const endOf = (root: ParentNode) => {
  const shown = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].filter(item => !item.closest("[hidden], [data-off]"))
  return Math.max(0, ...shown("[data-at]").map(item => Number(item.dataset.at)), ...shown("[data-end]").map(item => Number(item.dataset.end)),
    ...shown("[data-pane][data-done]").map(item => Number(item.dataset.done)))
}
