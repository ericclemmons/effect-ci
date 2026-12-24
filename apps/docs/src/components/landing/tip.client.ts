// The page's one tooltip (Eric, review 12: "an instant, React-y sort of tooltip"): any element with [data-tip] shows its words
// the moment the mouse is on it, also under a transparent layer that scrubs; on a phone after a tap, until the next one. With the
// keyboard a timeline ([data-tips], one tab stop) goes from pill to pill with the arrow keys, and its window shows that moment ("seek").
const make = () => { const tip = document.createElement("div"); tip.className = "tip"; tip.role = "tooltip"; tip.id = "tip"; tip.hidden = true; document.body.append(tip); return tip }
let tip: HTMLElement | undefined, shown: Element | undefined, still = false
const hide = () => { if (tip) tip.hidden = true; shown = undefined }
const show = (on: HTMLElement | SVGElement, x?: number) => {
  if (!tip?.isConnected) tip = make()
  if (shown !== on) { tip.textContent = on.dataset.tip!; tip.hidden = false; shown = on }
  const box = on.getBoundingClientRect(), own = tip.getBoundingClientRect(), middle = x ?? box.left + box.width / 2
  const top = box.top - own.height - 8
  tip.style.transform = `translate(${Math.round(Math.max(8, Math.min(document.documentElement.clientWidth - own.width - 8, middle - own.width / 2)))}px, ${Math.round(top < 60 ? box.bottom + 8 : top)}px)`
}
// A pill can be a pixel wide: the nearest one within a few pixels counts.
const under = (x: number, y: number) => {
  for (const dx of [0, -3, 3, -6, 6]) { const on = document.elementsFromPoint(x + dx, y).find(element => element.closest("[data-tip]"))?.closest<HTMLElement>("[data-tip]"); if (on) return on }
}
document.addEventListener("pointermove", event => {
  if (event.pointerType === "touch") return
  still = false
  const on = under(event.clientX, event.clientY)
  on ? show(on, event.clientX) : hide()
}, { passive: true })
document.addEventListener("pointerdown", event => {
  if (event.pointerType !== "touch") return
  const on = under(event.clientX, event.clientY)
  on ? show(on, event.clientX) : hide()
}, { passive: true })
document.addEventListener("pointerleave", hide)
addEventListener("scroll", () => { if (!still) hide() }, { passive: true })
document.addEventListener("keydown", event => {
  if (event.key === "Escape") return hide()
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0, area = event.target instanceof HTMLElement ? event.target : undefined
  if (!step || !area?.matches("[data-tips]")) return
  const pills = [...area.querySelectorAll<HTMLElement>("[data-tip]")]
  if (!pills.length) return
  event.preventDefault()
  const now = pills.indexOf(shown as HTMLElement), on = pills[now < 0 ? step > 0 ? 0 : pills.length - 1 : Math.max(0, Math.min(pills.length - 1, now + step))]!
  still = true
  show(on)
  area.setAttribute("aria-describedby", "tip")
  if (on.dataset.end) on.dispatchEvent(new CustomEvent("seek", { bubbles: true, detail: Number(on.dataset.end) }))
})
document.addEventListener("focusout", event => { if (event.target instanceof HTMLElement && event.target.matches("[data-tips]")) { still = false; hide() } })
export {}
