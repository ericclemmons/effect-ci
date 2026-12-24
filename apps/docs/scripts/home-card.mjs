// Draws the homepage's link preview, public/ci-for-agentic-scale.png: node scripts/home-card.mjs
// X keeps a picture by its address, so a changed picture gets a new name (src/components/landing/preview.ts).
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { open } from "./browser.mjs"

const at = path => resolve(import.meta.dirname, "..", path)
const font = readFileSync(at("node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2")).toString("base64")
const logo = readFileSync(at("../effect-ci/assets/bolt-stack.svg"), "utf8")
const out = process.argv[2] ?? at("public/ci-for-agentic-scale.png")
const browser = await open()
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } })
// The lower edge stays empty: X lays the page's title over it.
await page.setContent(`<style>
  @font-face { font-family: Inter; src: url(data:font/woff2;base64,${font}); font-weight: 100 900; }
  body { margin: 0; width: 1200px; height: 630px; position: relative; overflow: hidden; background: linear-gradient(90deg, #fff 782px, #f38020 782px); color: #171717; font-family: Inter; }
  svg { position: absolute; right: -112px; top: -16px; clip-path: inset(0 0 0 166px); width: 646px; height: 646px; }
  .words { position: absolute; left: 72px; top: 50px; z-index: 1; }
  h1 { margin: 0; font-size: 130px; line-height: .96; letter-spacing: -.05em; font-weight: 720; }
  p { margin: 28px 0 0; font-size: 44px; line-height: 1.18; letter-spacing: -.03em; font-weight: 650; white-space: nowrap; } i { font-style: normal; font-size: 1.3em; line-height: 0; vertical-align: -.06em; }
</style><div class="words"><h1>CI for<br>Agentic<br>Scale</h1><p>4.5× faster than GitHub Actions,<br>at <i>⅛</i> of the cost</p></div>${logo}`)
await page.evaluate(() => document.fonts.ready)
await page.screenshot({ path: out })
await browser.close()
