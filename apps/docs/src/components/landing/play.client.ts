// Replays the landing page's proofs on one clock (engine.ts). Each [data-play] root is
// rendered finished; it starts when most of it is on screen, and starts over the next time. Replay buttons and tabs restart it. Reduced motion keeps
// everything finished.
import { paint, endOf } from "./engine"

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches
const frames = new WeakMap<HTMLElement, number>()

// A window with data-gate stops at that time and waits for the reader: a [data-answer]
// button answers its question, and the parts marked [data-on] follow (open, yes or no).
const gateOf = (root: HTMLElement) => root.dataset.gate && !root.dataset.answered ? Number(root.dataset.gate) : Infinity
const answer = (root: HTMLElement, value?: string) => {
  if (value) root.dataset.answered = value
  else delete root.dataset.answered
  for (const part of root.querySelectorAll<HTMLElement>("[data-on]")) part.toggleAttribute("hidden", part.dataset.on !== (value ?? "open"))
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-answer]")) button.disabled = !!value
}

const stop = (root: HTMLElement) => {
  cancelAnimationFrame(frames.get(root) ?? 0)
  frames.delete(root)
  root.classList.remove("playing")
  paint(root, gateOf(root))
}

const play = (root: HTMLElement, from = 0) => {
  cancelAnimationFrame(frames.get(root) ?? 0)
  if (reduced) return paint(root, gateOf(root))
  const end = Math.min(endOf(root), gateOf(root))
  const began = performance.now() - from
  root.classList.add("playing")
  if (!from) for (const body of root.querySelectorAll<HTMLElement>(".body")) body.scrollTop = 0
  const tick = (now: number) => {
    const t = now - began
    if (t < end) { paint(root, t); frames.set(root, requestAnimationFrame(tick)) }
    else stop(root)
  }
  frames.set(root, requestAnimationFrame(tick))
}
const restart = (root: HTMLElement) => { if (root.dataset.gate) answer(root); play(root) }

// Bound again on every page load: the site swaps pages without a reload (ClientRouter), and a
// button of the page before is not the button on this one.
const bind = () => {
  const roots = [...document.querySelectorAll<HTMLElement>("[data-play]")]
  for (const root of roots) {
    root.querySelector("[data-replay-btn]")?.addEventListener("click", () => restart(root))
    if (!root.dataset.gate) continue
    answer(root)
    paint(root, gateOf(root))
    for (const button of root.querySelectorAll<HTMLElement>("[data-answer]")) button.addEventListener("click", () => {
      if (root.dataset.answered) return
      answer(root, button.dataset.answer)
      play(root, Number(root.dataset.gate))
    })
  }
  // Tabs ([data-tabs]): a button shows the panels with its name and replays them. A name can
  // carry its group ("view:slack"): then only that group's panels change, and another file
  // ("file-…:…") is only looked at, so nothing replays. Arrow keys move between tabs.
  for (const tabs of document.querySelectorAll<HTMLElement>("[data-tabs]")) {
    const buttons = [...tabs.querySelectorAll<HTMLElement>("[data-tab-for]")]
    const panels = [...tabs.querySelectorAll<HTMLElement>("[data-tab-panel]")]
    const group = (name: string) => name.includes(":") ? name.split(":")[0]! : ""
    const choose = (button: HTMLElement) => {
      const name = button.dataset.tabFor!
      for (const other of buttons.filter(other => group(other.dataset.tabFor!) === group(name))) {
        other.setAttribute("aria-selected", String(other === button))
        other.tabIndex = other === button ? 0 : -1
      }
      for (const panel of panels.filter(panel => group(panel.dataset.tabPanel!) === group(name))) {
        // In a [data-stack] every panel keeps its place, so a tab never changes the window's size.
        const off = panel.dataset.tabPanel !== name
        if (panel.parentElement!.matches("[data-stack]")) panel.toggleAttribute("data-off", off)
        else panel.hidden = off
        const root = panel.matches("[data-play]") ? panel : panel.querySelector<HTMLElement>("[data-play]")
        if (root) off ? stop(root) : restart(root)
      }
      const around = tabs.closest<HTMLElement>("[data-play]")
      if (around && !group(name).startsWith("file")) restart(around)
    }
    for (const button of buttons) {
      button.addEventListener("click", () => choose(button))
      button.addEventListener("keydown", (event) => {
        const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
        if (!step) return
        const row = buttons.filter(other => group(other.dataset.tabFor!) === group(button.dataset.tabFor!))
        const next = row[(row.indexOf(button) + step + row.length) % row.length]!
        event.preventDefault()
        next.focus()
        choose(next)
      })
    }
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
  if (reduced || !("IntersectionObserver" in window)) return
  // A window waits, empty, until most of it is on screen (of the screen, when it is taller), so
  // nothing has played before it is seen. Out of sight it gets ready to start over; an answer the
  // reader gave stays.
  const waiting = new Set(roots)
  const enough = (entry: IntersectionObserverEntry) =>
    entry.intersectionRect.height >= 0.6 * Math.min(entry.boundingClientRect.height, entry.rootBounds?.height ?? innerHeight)
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const root = entry.target as HTMLElement
      if (root.dataset.answered) continue
      if (entry.isIntersecting && enough(entry) && waiting.has(root) && !root.closest("[hidden], [data-off]")) { waiting.delete(root); play(root) }
      else if (!entry.isIntersecting) { stop(root); paint(root, 0); waiting.add(root) }
    }
  }, { threshold: Array.from({ length: 21 }, (_, i) => i / 20) })
  for (const root of roots) { paint(root, 0); seen.observe(root) }
  document.addEventListener("astro:before-swap", () => seen.disconnect(), { once: true })
}
document.addEventListener("astro:page-load", bind)
