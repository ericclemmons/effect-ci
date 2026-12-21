// The one replay clock behind every terminal and timeline (play.client.ts, RunReplay).
// `paint(root, t)` shows the world at `t` ms:
//   [data-at]                → hidden (data-pending) until t ≥ at
//   [data-start][data-end]   → --p, 0..1, how far a timeline segment has run
//   [data-pane]              → a terminal pane: its newest printed line is the running one
//                              (data-current) until the pane's data-done, then its last
//                              line is the result (data-final). The pane follows its newest line.
// Server-rendered pages are already painted at the end, so nothing depends on JavaScript.
export const paint = (root: ParentNode, t: number) => {
  for (const item of root.querySelectorAll<HTMLElement>("[data-at]")) {
    const on = Number(item.dataset.at) <= t
    if (on === item.hasAttribute("data-pending")) item.toggleAttribute("data-pending", !on)
  }
  for (const seg of root.querySelectorAll<HTMLElement>("[data-start][data-end]")) {
    const start = Number(seg.dataset.start), end = Number(seg.dataset.end)
    seg.style.setProperty("--p", String(Math.max(0, Math.min(1, (t - start) / (end - start || 1)))))
  }
  for (const pane of root.querySelectorAll<HTMLElement>("[data-pane]")) paintPane(pane, t)
}

export const paintPane = (pane: HTMLElement, t: number) => {
  const lines = [...pane.querySelectorAll<HTMLElement>(".l")]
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

/** When everything in `root` has happened, in ms. */
export const endOf = (root: ParentNode) => Math.max(0,
  ...[...root.querySelectorAll<HTMLElement>("[data-at]")].map(item => Number(item.dataset.at)),
  ...[...root.querySelectorAll<HTMLElement>("[data-end]")].map(item => Number(item.dataset.end)),
  ...[...root.querySelectorAll<HTMLElement>("[data-pane][data-done]")].map(item => Number(item.dataset.done)))
