// Replays the landing page's proofs (terminals, graphs, diffs). Each is rendered
// finished; on scroll into view, its [data-at] children hide and reappear at their
// time in ms. Reduced motion keeps everything finished.
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches
const timers = new WeakMap<Element, number[]>()

const play = (root: HTMLElement) => {
  for (const id of timers.get(root) ?? []) clearTimeout(id)
  const items = [...root.querySelectorAll<HTMLElement>("[data-at]")]
  for (const item of items) item.setAttribute("data-pending", "")
  root.classList.add("playing")
  const scrollers = [...root.querySelectorAll<HTMLElement>(".body")]
  for (const scroller of scrollers) scroller.scrollTop = 0
  const ids = items.map(item => window.setTimeout(() => {
    item.removeAttribute("data-pending")
    // Follow the newest line inside the terminal only; never scroll the page.
    const scroller = item.closest<HTMLElement>(".body")
    if (scroller) {
      const bottom = item.offsetTop + item.offsetHeight
      if (bottom > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = bottom - scroller.clientHeight + 16
    }
  }, Number(item.dataset.at)))
  const end = Math.max(0, ...items.map(item => Number(item.dataset.at)))
  ids.push(window.setTimeout(() => root.classList.remove("playing"), end + 50))
  timers.set(root, ids)
}

const roots = [...document.querySelectorAll<HTMLElement>("[data-play]")]
for (const root of roots) {
  root.querySelector("[data-replay-btn]")?.addEventListener("click", () => play(root))
}
// Tabs ([data-tabs]): a button shows its panel and replays it.
for (const tabs of document.querySelectorAll<HTMLElement>("[data-tabs]")) {
  const buttons = [...tabs.querySelectorAll<HTMLElement>("[data-tab-for]")]
  const panels = [...tabs.querySelectorAll<HTMLElement>("[data-tab-panel]")]
  for (const button of buttons) button.addEventListener("click", () => {
    for (const other of buttons) other.setAttribute("aria-selected", String(other === button))
    for (const panel of panels) {
      panel.hidden = panel.dataset.tabPanel !== button.dataset.tabFor
      if (!panel.hidden && !reduced) play(panel.querySelector<HTMLElement>("[data-play]") ?? panel)
    }
  })
}
if (!reduced && "IntersectionObserver" in window) {
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      seen.unobserve(entry.target)
      play(entry.target as HTMLElement)
    }
  }, { threshold: 0.35 })
  for (const root of roots) seen.observe(root)
}
