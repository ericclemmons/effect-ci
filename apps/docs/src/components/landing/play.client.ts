// Replays the landing page's proofs on one clock (engine.ts). Each [data-play] root is
// rendered finished; every time it scrolls into view it starts over, and it settles on the
// finished state when it leaves. Replay buttons and tabs restart it. Reduced motion keeps
// everything finished.
import { paint, endOf } from "./engine"

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches
const frames = new WeakMap<HTMLElement, number>()

const stop = (root: HTMLElement) => {
  cancelAnimationFrame(frames.get(root) ?? 0)
  frames.delete(root)
  root.classList.remove("playing")
  paint(root, Infinity)
}

const play = (root: HTMLElement) => {
  cancelAnimationFrame(frames.get(root) ?? 0)
  if (reduced) return paint(root, Infinity)
  const end = endOf(root)
  const began = performance.now()
  root.classList.add("playing")
  for (const body of root.querySelectorAll<HTMLElement>(".body")) body.scrollTop = 0
  const tick = (now: number) => {
    const t = now - began
    paint(root, t)
    if (t < end) frames.set(root, requestAnimationFrame(tick))
    else stop(root)
  }
  frames.set(root, requestAnimationFrame(tick))
}

const roots = [...document.querySelectorAll<HTMLElement>("[data-play]")]
for (const root of roots) root.querySelector("[data-replay-btn]")?.addEventListener("click", () => play(root))
// Tabs ([data-tabs]): a button shows its panel and replays it.
for (const tabs of document.querySelectorAll<HTMLElement>("[data-tabs]")) {
  const buttons = [...tabs.querySelectorAll<HTMLElement>("[data-tab-for]")]
  const panels = [...tabs.querySelectorAll<HTMLElement>("[data-tab-panel]")]
  for (const button of buttons) button.addEventListener("click", () => {
    for (const other of buttons) other.setAttribute("aria-selected", String(other === button))
    for (const panel of panels) {
      panel.hidden = panel.dataset.tabPanel !== button.dataset.tabFor
      const root = panel.matches("[data-play]") ? panel : panel.querySelector<HTMLElement>("[data-play]")
      if (root) panel.hidden ? stop(root) : play(root)
    }
  })
}
// Hover a timeline to scrub its window: the pointer's x is the time shown everywhere in it.
for (const timeline of document.querySelectorAll<HTMLElement>(".timeline[data-span]:not(.axis-only)")) {
  const root = timeline.closest<HTMLElement>("[data-play]")
  const tracks = [...timeline.querySelectorAll<HTMLElement>(".track")]
  if (!root || !tracks.length) continue
  const span = Number(timeline.dataset.span)
  timeline.addEventListener("pointermove", (event) => {
    const box = tracks[0]!.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right) return
    cancelAnimationFrame(frames.get(root) ?? 0)
    frames.delete(root)
    root.classList.remove("playing")
    timeline.classList.add("scrubbing")
    timeline.style.setProperty("--scrub-x", `${event.clientX - timeline.getBoundingClientRect().left}px`)
    paint(root, ((event.clientX - box.left) / box.width) * span)
  })
  timeline.addEventListener("pointerleave", () => {
    timeline.classList.remove("scrubbing")
    paint(root, Infinity)
  })
}
if (!reduced && "IntersectionObserver" in window) {
  // Every entry replays; leaving settles it finished.
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const root = entry.target as HTMLElement
      if (entry.isIntersecting) { if (!root.closest("[hidden]")) play(root) }
      else stop(root)
    }
  }, { threshold: 0.3 })
  for (const root of roots) seen.observe(root)
}
