// Replays the landing page's proofs on one clock (engine.ts). Each [data-play] root is
// rendered finished; it starts when most of it is on screen, and starts over the next time. Replay buttons and tabs restart it. Reduced motion keeps
// everything finished.
import { inView, paint, endOf } from "./engine"

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches
const frames = new WeakMap<HTMLElement, number>()
// Where a window that plays, or is held, stands (ms); one that has finished has none.
const times = new WeakMap<HTMLElement, number>()

// A window with data-gate stops at that time and waits for the reader: a [data-answer]
// button answers its question, and the parts marked [data-on] follow (open, yes or no).
const gateOf = (root: HTMLElement) => root.dataset.gate && !root.dataset.answered ? Number(root.dataset.gate) : Infinity
// A window with data-press asks as well, but plays on: its own pointer answers yes at that time,
// unless the reader answers first (Pointer.astro). After a no it ends at data-no-end.
const pressOf = (root: HTMLElement) => Number(root.dataset.press ?? Infinity)
const lastOf = (root: HTMLElement) => root.dataset.answered === "no" ? Number(root.dataset.noEnd ?? Infinity) : gateOf(root)
const answer = (root: HTMLElement, value?: string) => {
  if (value) root.dataset.answered = value
  else { delete root.dataset.answered; delete root.dataset.byReader }
  for (const part of root.querySelectorAll<HTMLElement>("[data-on]")) part.toggleAttribute("hidden", part.dataset.on !== (value ?? "open"))
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-answer]")) button.disabled = !!value
}

const stop = (root: HTMLElement) => {
  cancelAnimationFrame(frames.get(root) ?? 0)
  frames.delete(root)
  root.classList.remove("playing")
  times.delete(root)
  paint(root, lastOf(root))
}

const play = (root: HTMLElement, from = 0) => {
  cancelAnimationFrame(frames.get(root) ?? 0)
  if (reduced) return paint(root, lastOf(root))
  let end = Math.min(endOf(root), lastOf(root))
  const began = performance.now() - from
  root.classList.add("playing")
  paint(root, from)
  if (!from) for (const body of root.querySelectorAll<HTMLElement>(".body")) body.scrollTop = 0
  const tick = (now: number) => {
    // A frame's time can lie just before the click that started it.
    const t = Math.max(0, now - began)
    if (t >= pressOf(root) && !root.dataset.answered) { answer(root, "yes"); end = endOf(root) }
    if (t < end) { paint(root, t); times.set(root, t); frames.set(root, requestAnimationFrame(tick)) }
    else stop(root)
  }
  frames.set(root, requestAnimationFrame(tick))
}
const restart = (root: HTMLElement) => { if (root.dataset.gate || root.dataset.press && !reduced) answer(root); play(root) }

// Bound again on every page load: the site swaps pages without a reload (ClientRouter), and a
// button of the page before is not the button on this one.
const bind = () => {
  const roots = [...document.querySelectorAll<HTMLElement>("[data-play]")]
  for (const root of roots) {
    root.querySelector("[data-replay-btn]")?.addEventListener("click", () => restart(root))
    if (root.dataset.press && !reduced) for (const button of root.querySelectorAll<HTMLElement>("[data-answer]")) button.addEventListener("click", () => {
      if (root.dataset.answered) return
      root.dataset.byReader = ""
      answer(root, button.dataset.answer)
      play(root, pressOf(root))
    })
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
  // The numbered steps are a window's timeline (Track.astro): the mouse on them, a finger or the arrow keys
  // show that moment. When the mouse leaves, the window goes on where it was.
  for (const track of document.querySelectorAll<HTMLInputElement>("[data-track]")) {
    const root = track.closest<HTMLElement>("[data-play]")
    if (!root) continue
    const dots = [...track.closest("ol")!.querySelectorAll<HTMLElement>("li[data-at]")]
    const show = (share: number) => {
      const all = track.getBoundingClientRect(), x = all.left + share * all.width
      const spots = dots.map(dot => { const box = dot.querySelector(".dot")!.getBoundingClientRect(); return { x: box.left + box.width / 2, at: Number(dot.dataset.at) } })
      const i = Math.max(0, spots.findLastIndex(spot => spot.x <= x)), from = spots[i]!, to = spots[i + 1] ?? { x: all.right, at: Number(track.dataset.endAt) }
      const t = from.at + Math.max(0, Math.min(1, (x - from.x) / (to.x - from.x || 1))) * (to.at - from.at)
      cancelAnimationFrame(frames.get(root) ?? 0)
      frames.delete(root)
      root.classList.remove("playing")
      if (root.dataset.press && root.dataset.byReader === undefined) answer(root, t >= pressOf(root) ? "yes" : undefined)
      paint(root, t)
      times.set(root, t)
    }
    let back: { t: number; playing: boolean } | undefined
    track.addEventListener("input", () => { back = undefined; show(Number(track.value) / 1000) })
    track.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "mouse") return
      back ??= { t: times.get(root) ?? Infinity, playing: root.classList.contains("playing") }
      const box = track.getBoundingClientRect()
      show((event.clientX - box.left) / box.width)
    })
    track.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "mouse" || !back) return
      const { t, playing } = back
      back = undefined
      if (root.dataset.press && root.dataset.byReader === undefined) answer(root, t >= pressOf(root) ? "yes" : undefined)
      if (playing) play(root, t); else paint(root, t === Infinity ? lastOf(root) : t)
    })
  }
  // A timeline ([data-span], ms) scrubs its window: the mouse or a finger on it shows that moment everywhere in the window, and when
  // it leaves, the window goes on where it was. The arrow keys go from pill to pill (tip.client.ts, "seek").
  const seek = (root: HTMLElement, t: number) => {
    cancelAnimationFrame(frames.get(root) ?? 0)
    frames.delete(root)
    root.classList.remove("playing")
    if (root.dataset.press && root.dataset.byReader === undefined) answer(root, t >= pressOf(root) ? "yes" : undefined)
    paint(root, t)
    times.set(root, t)
  }
  for (const root of roots) root.addEventListener("seek", event => seek(root, (event as CustomEvent<number>).detail))
  for (const timeline of document.querySelectorAll<HTMLElement>("[data-span]:not(.empty)")) {
    const root = timeline.closest<HTMLElement>("[data-play]"), track = timeline.querySelector<HTMLElement>(".track")
    if (!root || !track) continue
    let back: { t: number; playing: boolean } | undefined
    const move = (event: PointerEvent) => {
      const box = track.getBoundingClientRect()
      if (event.clientX < box.left - 8 || event.clientX > box.right + 8) return
      back ??= { t: times.get(root) ?? Infinity, playing: root.classList.contains("playing") }
      root.classList.add("scrubbing")
      seek(root, Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * Number(timeline.dataset.span))
    }
    timeline.addEventListener("pointermove", move)
    timeline.addEventListener("pointerdown", move)
    timeline.addEventListener("pointerleave", () => {
      if (!back) return
      const { t, playing } = back
      back = undefined
      root.classList.remove("scrubbing")
      if (playing) play(root, t); else seek(root, t === Infinity ? lastOf(root) : t)
      if (t === Infinity) times.delete(root)
    })
  }
  if (reduced) for (const root of roots) paint(root, lastOf(root))
  if (reduced || !("IntersectionObserver" in window)) return
  // A window waits, empty, until its terminal or timeline comes into view (engine.ts, inView), so
  // nothing has played before it is seen. Out of sight it gets ready to start over; an answer the
  // reader gave stays.
  const waiting = new Set(roots), near = new Set<HTMLElement>()
  // The observer reports every window once at the start; those out of sight already stand at their start.
  const unseen = new Set(roots)
  const answered = (root: HTMLElement) => root.dataset.gate ? !!root.dataset.answered : root.dataset.byReader !== undefined
  const look = () => {
    for (const root of near) if (waiting.has(root) && !answered(root) && !root.closest("[hidden], [data-off]") && inView(root)) { waiting.delete(root); play(root) }
  }
  let asked = 0
  const scrolled = () => { asked ||= requestAnimationFrame(() => { asked = 0; look() }) }
  addEventListener("scroll", scrolled, { passive: true })
  addEventListener("resize", scrolled, { passive: true })
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const root = entry.target as HTMLElement, first = unseen.delete(root)
      if (entry.isIntersecting) { near.add(root); continue }
      near.delete(root)
      if (first) continue
      if (!answered(root)) { stop(root); if (root.dataset.press) answer(root); paint(root, 0); waiting.add(root) }
    }
    look()
  })
  for (const root of roots) { if (root.dataset.press) answer(root); paint(root, 0); seen.observe(root) }
  document.addEventListener("astro:before-swap", () => { seen.disconnect(); removeEventListener("scroll", scrolled); removeEventListener("resize", scrolled) }, { once: true })
}
document.addEventListener("astro:page-load", bind)
