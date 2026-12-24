import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, resolve } from "node:path"
import { chromium } from "playwright-core"

// The built site on a port of its own, and a browser to look at it. The banner's post stays the page's own quote: no test asks X.
export const withoutX = page => page.route(/twitter\.com|x\.com|twimg\.com/, route => route.abort())
const dist = resolve(import.meta.dirname, "../dist")
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" }
export const serve = () => new Promise(done => {
  const server = createServer((request, response) => {
    let file = join(dist, decodeURIComponent(new URL(request.url, "http://x").pathname))
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html")
    if (!file.startsWith(dist) || !existsSync(file)) return response.writeHead(404).end()
    response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file))
  }).listen(0, "127.0.0.1", () => done(server))
})
export const open = async () => {
  for (const options of [{ channel: "chrome" }, { executablePath: process.env.DOCS_BROWSER }, {}]) {
    if ("executablePath" in options && !options.executablePath) continue
    try { return await chromium.launch(options) } catch {}
  }
}
