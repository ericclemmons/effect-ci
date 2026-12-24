// Types on hover (TypedCode.astro). The popup is fixed, so no window cuts it off. One Tab stop per file; the arrow keys go on.
// Below the name, above it when there is no room, and always whole on the screen.
const place = (name: HTMLElement) => {
  const popup = name.querySelector<HTMLElement>(".twoslash-popup-container")!, at = name.getBoundingClientRect()
  popup.style.left = popup.style.top = "0"
  popup.style.visibility = at.bottom < 0 || at.top > innerHeight ? "hidden" : ""
  const { width, height } = popup.getBoundingClientRect(), below = at.bottom + 6
  popup.style.left = `${Math.max(12, Math.min(at.left, innerWidth - width - 12))}px`
  popup.style.top = `${below + height + 12 <= innerHeight ? below : Math.max(12, Math.min(at.top, innerHeight) - 6 - height)}px`
}
let open: HTMLElement | undefined
const show = (name?: HTMLElement) => {
  if (open === name) return
  open?.removeAttribute("data-open")
  open = name
  if (name) { name.setAttribute("data-open", ""); place(name) }
}
const bind = () => {
  open = undefined
  for (const file of document.querySelectorAll<HTMLElement>(".typed")) {
    const names = [...file.querySelectorAll<HTMLElement>(".twoslash-hover")]
    for (const [i, name] of names.entries()) {
      name.tabIndex = i ? -1 : 0
      name.addEventListener("pointerenter", event => { if (event.pointerType === "mouse") show(name) })
      name.addEventListener("pointerleave", event => { if (event.pointerType === "mouse") show() })
      name.addEventListener("click", () => show(name))
      name.addEventListener("focus", () => { if (name.matches(":focus-visible")) show(name) })
      name.addEventListener("blur", () => show())
      name.addEventListener("keydown", event => {
        const step = /ArrowRight|ArrowDown/.test(event.key) ? 1 : /ArrowLeft|ArrowUp/.test(event.key) ? -1 : 0
        if (event.key === "Escape") return show()
        const next = step && names[i + step]
        if (!next) return
        event.preventDefault()
        name.tabIndex = -1; next.tabIndex = 0; next.focus()
      })
    }
  }
}
document.addEventListener("astro:page-load", bind)
document.addEventListener("pointerdown", event => { if (open && !open.contains(event.target as Node)) show() })
// It follows its name, unseen while the name is off the screen: the scroll that brings a name into view must not close it.
addEventListener("scroll", () => { if (open) place(open) }, { passive: true })
