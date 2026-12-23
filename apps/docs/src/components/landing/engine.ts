// The one replay clock behind every terminal and timeline (play.client.ts).
// `paint(root, t)` shows the world at `t` ms:
//   [data-at]                → hidden (data-pending) until t ≥ at, and again from data-until
//   [data-clock]             → a side's clock in real seconds: data-clock is its total, data-speed the replay's
//   [data-start][data-end]   → --p, 0..1, how far a timeline segment has run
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
    seg.style.setProperty("--p", String(Math.max(0, Math.min(1, (t - start) / (end - start || 1)))))
  }
  // Every timeline's scrubber in the window stands at the same moment.
  for (const head of root.querySelectorAll<HTMLElement>("[data-head]")) {
    const now = Math.min(t, Number(head.dataset.head))
    head.style.left = `${now / Number(head.dataset.head) * 100}%`
    head.querySelector("output")!.textContent = `${(now / Number(head.dataset.unit)).toFixed(1)}s`
  }
  for (const clock of root.querySelectorAll<HTMLElement>("[data-clock]")) {
    const total = Number(clock.dataset.clock), now = Math.min(total, (t / 1000) * Number(clock.dataset.speed ?? 1))
    clock.textContent = now.toFixed(1)
    clock.toggleAttribute("data-stopped", now >= total)
  }
  for (const pane of root.querySelectorAll<HTMLElement>("[data-pane]")) paintPane(pane, t)
}

export const paintPane = (pane: HTMLElement, t: number) => {
  const lines = [...pane.querySelectorAll<HTMLElement>(".l:not([hidden])")]
  const shown = lines.filter(line => !line.hasAttribute("data-pending"))
  const done = t >= Number(pane.dataset.done ?? Infinity)
  const newest = shown.at(-1)
  for (const line of lines) {
    line.toggleAttribute("data-current", !done && line === newest)
    line.toggleAttribute("data-final", done && line === lines.at(-1))
  }
  const body = pane.querySelector<HTMLElement>(".body")
  if (body && newest && body.scrollHeight > body.clientHeight) {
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
