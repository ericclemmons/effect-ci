import { globSync, readFileSync } from "node:fs"
import { basename, dirname, extname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "@babel/parser"
import { instance as graphviz } from "@viz-js/viz"
import { render as pele } from "pele"

export const root = fileURLToPath(new URL("../../../", import.meta.url))
export const repository = "https://github.com/ericclemmons/effect-ci"
export const patterns = [
  "README.md", "examples/*.md", "examples/*/README.md",
  "examples/*/*.md", "apps/*/*.md",
  "apps/repair-ai/scripts/README.md", "packages/*/*.md", "packages/cloudflare/src/*.md",
]

// Old benchmarks and predictions: their numbers aren't what a run gives today, so they stay in
// the repository (links go to GitHub) and off the docs site.
const unpublished = new Set(["effect-replay", "turbo-split-bench", "fanout-reuse-bench"])

export const documentationId = (path) => path === "apps/docs/ABOUT.md" ? "index" : path === "README.md" ? "install" : path === "examples/demo/README.md" ? "walkthrough" : path.replace(/(^|\/)README\.md$/, "").replace(/\.md$/, "").toLowerCase() || "index"

export function pages() {
  return [...new Set(globSync(patterns, { cwd: root }))].filter(path => !path.endsWith("/AGENTS.md") && !unpublished.has(path.split("/")[1])).sort().map((path) => {
    const body = readFileSync(resolve(root, path), "utf8")
    const id = documentationId(path)
    return { path, id, body, title: body.match(/^# (.+)$/m)?.[1] ?? path }
  }).flatMap(page => page.id === "walkthrough" ? [{ ...page, id: "examples/demo" }, page] : [page])
}

export const href = (id) => id === "index" ? "/" : `/${id}/`

export function sidebar() {
  const docs = pages()
  const recipes = new Map(docs.filter((page) => /^examples\/[^/]+\/README\.md$/.test(page.path))
    .map((page) => [page.path.split("/")[1], page]))
  const groups = []
  const byLabel = (a, b) => a.label.localeCompare(b.label, "en", { sensitivity: "base" })
  const why = new Set([
    "zero-config", "exported-actions", "snapshot-fanout", "image-fanout", "timing-aware-splitting",
    "turbo-distributed", "traced-cache", "verification-evidence",
    "dependency-aware-reruns", "supersede-by-inputs", "immutable-attempts", "deploy-changed-output",
  ])
  const reference = new Set(["workspace", "source-providers", "cache-policy", "retry", "secure-secrets", "secret-outbound"])
  const guides = (include) => [...recipes].filter(([name]) => include(name))
    .map(([, page]) => ({ label: page.title, link: href(page.id) })).sort(byLabel)
  for (const section of readFileSync(resolve(root, "examples/README.md"), "utf8").split(/^## /m).slice(1)) {
    const [label] = section.split("\n")
    if (!label.startsWith("CI.")) continue
    const api = docs.find(page => page.title === label)
    if (!api) throw new Error(`Missing API page for ${label}`)
    const methods = [...api.body.matchAll(/^## (\w+)$/gm)].map(([, method]) => ({
      label: method, link: `${href(api.id)}#${method.toLowerCase()}`,
    }))
    groups.push(methods.length ? { label, collapsed: true, items: [
      { label: "Overview", link: href(api.id) },
      ...methods.sort(byLabel),
    ] } : { label, link: href(api.id) })
  }
  return [
    { label: "About", link: "/" },
    { label: "Features", link: href("examples/features") },
    { label: "Why Effect CI", collapsed: true, items: [
      { label: "Composition and performance", link: href("examples/why") },
      ...guides(name => why.has(name)),
    ] },
    { label: "Getting started", items: [
      { label: "Install", link: href("install") },
      { label: "Walkthrough", link: href("walkthrough") },
    ] },
    { label: "Guides", items: [
      { label: "GitHub", link: href("examples/github") },
      { label: "Migrate from GitHub Actions", link: href("examples/migrate") },
      { label: "Self-hosting", link: href("apps/effect-ci/self-host") },
      { label: "Demo host", link: href("apps/effect-ci/demo-host") },
      { label: "Ecosystem", link: href("examples/ecosystem") },
      { label: "Execution evidence", link: href("examples/coverage") },
    ] },
    { label: "Examples", collapsed: true, items: [
      { label: "Overview", link: href("examples") },
      ...guides(name => !why.has(name) && !reference.has(name)),
    ] },
    { label: "Reference", collapsed: true, items: [
      { label: "SDK overview", link: href("packages/ci") },
      { label: "CLI", link: href("packages/cli") },
      { label: "API examples", collapsed: true, items: guides(name => reference.has(name)) },
      ...groups.sort(byLabel),
    ] },
    { label: "Development", collapsed: true, items: [
      { label: "Repository wiring", link: href("apps/docs/laboratory") },
      { label: "Packages", collapsed: true, items: docs
        .filter(page => page.path.startsWith("packages/") && !page.title.startsWith("CI.") && !["packages/ci", "packages/cli"].includes(page.id))
        .map(page => ({ label: page.title, link: href(page.id) })).sort(byLabel) },
      { label: "Hosts and services", collapsed: true, items: docs.filter(page => page.path.startsWith("apps/") && page.id !== "index").map(page => ({ label: page.title, link: href(page.id) })).sort(byLabel) },
    ] },
  ]
}

function target(url, from) {
  const [path, fragment] = url.split("#")
  const absolute = resolve(dirname(from), decodeURI(path))
  if (relative(root, absolute).startsWith("..")) throw new Error(`Documentation points outside the repository: ${url}`)
  return { absolute, path: relative(root, absolute), fragment }
}

const languages = { ".ts": "ts", ".mts": "ts", ".js": "js", ".mjs": "js", ".json": "json", ".jsonc": "jsonc", ".yml": "yaml", ".yaml": "yaml", ".diff": "diff", ".sh": "sh", ".toml": "toml", ".txt": "text" }
const language = (path) => basename(path) === "Dockerfile" ? "dockerfile" : languages[extname(path)] ?? "text"

/** `"source"` links may carry Nimbus fence meta, such as `"source {2} ins=\"COPY\""`. */
const sourceTitle = (title) => title?.match(/^source(?:\s+(.+))?$/)

function validateMeta(meta, value, url) {
  const count = value.split("\n").length
  for (const [, spec] of meta.replace(/"[^"]*"|'[^']*'/g, " ").matchAll(/\{([^}]*)\}/g)) {
    for (const range of spec.split(",")) {
      const [start, end = start] = range.trim().split("-").map(Number)
      if (!(start >= 1 && end >= start && end <= count)) throw new Error(`Highlighted lines {${spec}} are outside the ${count}-line snippet: ${url}`)
    }
  }
  for (const [, double, single] of meta.matchAll(/"([^"]*)"|'([^']*)'/g)) {
    const text = double ?? single
    if (!value.includes(text)) throw new Error(`Highlighted text "${text}" is missing from the snippet: ${url}`)
  }
}

function snippet(url, from) {
  const file = target(url, from)
  let value = readFileSync(file.absolute, "utf8").trimEnd()
  let lines = ""
  const range = file.fragment?.match(/^L(\d+)(?:-L?(\d+))?$/)
  if (range) {
    const start = Number(range[1])
    const end = Number(range[2] ?? start)
    const source = value.split("\n")
    if (!(start >= 1 && end >= start && end <= source.length)) throw new Error(`Lines ${file.fragment} are outside the ${source.length}-line file ${file.path}`)
    value = source.slice(start - 1, end).join("\n")
    lines = start === end ? `#L${start}` : `#L${start}-L${end}`
  } else if (file.fragment?.startsWith("symbol=")) {
    const name = file.fragment.slice(7)
    const source = parse(value, { sourceType: "module", plugins: ["typescript"] })
    let statements = source.program.body
    let statement
    for (const part of name.split(".")) {
      statement = statements.find((node) => {
        const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node
        return declaration?.id?.name === part || node.key?.name === part ||
          declaration?.declarations?.some((item) => item.id.name === part) ||
          (part === "default" && node.type === "ExportDefaultDeclaration")
      })
      const declaration = statement?.type === "ExportNamedDeclaration" ? statement.declaration : statement
      statements = declaration?.body?.body ?? []
      if (!statement) break
    }
    if (!statement) throw new Error(`Missing documented symbol ${name} in ${file.path}`)
    const start = statement.loc.start.line
    const end = statement.loc.end.line
    const indent = statement.loc.start.column
    value = value.slice(statement.start - indent, statement.end).split("\n")
      .map(line => line.slice(Math.min(indent, line.match(/^ */)[0].length))).join("\n")
    lines = `#L${start}-L${end}`
  } else if (file.fragment?.startsWith("json=")) {
    const key = file.fragment.slice(5)
    const data = JSON.parse(value)
    if (!(key in data)) throw new Error(`Missing documented JSON key ${key} in ${file.path}`)
    value = JSON.stringify({ [key]: data[key] }, null, 2)
  } else if (file.fragment) {
    throw new Error(`Unknown source selector: ${url}`)
  }
  return { ...file, value, language: language(file.path), url: `${repository}/blob/main/${file.path}${lines}` }
}

/** Standard Markdown source links stay clickable on GitHub and expand on the site. */
// GitHub renders `> [!IMPORTANT]` blockquotes as callouts. Keep the same source
// readable on the docs site by turning the marker into a bold label.
const alerts = { NOTE: "Note", TIP: "Tip", IMPORTANT: "Important", WARNING: "Warning", CAUTION: "Caution" }
export function alert(blockquote) {
  const [paragraph] = blockquote.children
  const [first] = paragraph?.type === "paragraph" ? paragraph.children : []
  const match = first?.type === "text" && first.value.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n)?/)
  if (!match) return
  const rest = first.value.slice(match[0].length)
  const label = { type: "strong", children: [{ type: "text", value: `${alerts[match[1]]}:` }] }
  paragraph.children.splice(0, 1, label, ...(rest || paragraph.children.length > 1 ? [{ type: "text", value: ` ${rest}` }] : []))
}

/** For HTML only: an alert blockquote (after `alert`) becomes a styled callout. */
export function alertCallouts() {
  const kinds = new Map(Object.entries(alerts).map(([kind, label]) => [`${label}:`, kind.toLowerCase()]))
  const walk = (node) => {
    if (!node.children) return
    node.children = node.children.flatMap((child) => {
      walk(child)
      const [paragraph] = child.type === "blockquote" ? child.children : []
      const [label] = paragraph?.type === "paragraph" ? paragraph.children : []
      const [text] = label?.type === "strong" ? label.children : []
      const kind = text?.type === "text" ? kinds.get(text.value) : undefined
      if (!kind) return [child]
      return [
        { type: "html", value: `<div class="markdown-alert markdown-alert-${kind}">` },
        ...child.children,
        { type: "html", value: "</div>" },
      ]
    })
  }
  return (tree) => walk(tree)
}

/**
 * For HTML only: consecutive fences that each carry `tab="Label"` become one
 * tab group. GitHub and Markdown exports show them as consecutive fences.
 */
export function codeTabs() {
  const label = (node) => node.type === "code" ? node.meta?.match(/(?:^|\s)tab="([^"]+)"/)?.[1] : undefined
  const escape = (value) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
  const walk = (node) => {
    if (!node.children) return
    const children = []
    for (let index = 0; index < node.children.length; index++) {
      const child = node.children[index]
      walk(child)
      if (label(child) === undefined) {
        children.push(child)
        continue
      }
      const group = []
      while (index < node.children.length && label(node.children[index]) !== undefined) group.push(node.children[index++])
      index--
      children.push({ type: "html", value: '<div data-nb-tabs data-slot="tabs" class="code-tabs"><div data-nb-tabs-list role="tablist" data-slot="tabs-list" class="relative flex overflow-x-auto overscroll-x-contain border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"><span class="pointer-events-none absolute bottom-0 h-0.5 rounded-t-sm bg-brand transition-[left,width] duration-200 ease-out" data-nb-tabs-indicator data-slot="tabs-indicator" aria-hidden="true"></span></div><div class="mt-3">' })
      for (const code of group) {
        const name = label(code)
        code.meta = code.meta.replace(/(?:^|\s)tab="[^"]+"/, "").trim() || null
        children.push({ type: "html", value: `<div role="tabpanel" data-nb-tabs-content data-slot="tabs-content" data-nb-tab-label="${escape(name)}">` }, code, { type: "html", value: "</div>" })
      }
      children.push({ type: "html", value: "</div></div>" })
    }
    node.children = children
  }
  return (tree) => walk(tree)
}

// ```dot fences render as SVG here. ```mermaid fences stay source for agents' Markdown;
// the HTML draws them with Pele (see mermaidSvg).
const viz = await graphviz()
export function dotSvg(source) {
  const svg = viz.renderString(source, { format: "svg", graphAttributes: { bgcolor: "transparent" } })
  return svg.slice(svg.indexOf("<svg"))
}

/** Draws every `<pre class="mermaid">` in rendered HTML as Pele SVG, themed by globals.css. */
export function mermaidSvg(html) {
  return html.replace(/<pre class="mermaid">([\s\S]*?)<\/pre>/g, (_, escaped) => {
    const source = escaped.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&")
    return `<figure class="mermaid">${pele(source).svg}</figure>`
  })
}

export function repositoryMarkdown() {
  const docs = new Map(pages().map((page) => [page.path, page.id]))
  return (tree, file) => {
    const from = file.path
    if (!from) throw new Error("Repository Markdown needs its original file path")
    function rewrite(url, image = false) {
      if (!url || /^(?:[a-z]+:|\/|#)/i.test(url)) return url
      const destination = target(url, from)
      const doc = docs.get(destination.path) ?? docs.get(`${destination.path}/README.md`)
      if (!image && doc) return href(doc) + (destination.fragment ? `#${destination.fragment}` : "")
      return `${repository}/${image ? "raw" : "blob"}/main/${destination.path}${destination.fragment ? `#${destination.fragment}` : ""}`
    }
    function walk(node) {
      if (!node.children) return
      node.children = node.children.flatMap((child) => {
        if (child.type === "paragraph" && child.children.length === 1 && child.children[0].type === "link" && sourceTitle(child.children[0].title)) {
          const link = child.children[0]
          const [, meta = ""] = sourceTitle(link.title)
          const code = snippet(link.url, from)
          validateMeta(meta, code.value, link.url)
          link.url = code.url
          link.title = null
          const [label] = link.children
          const filename = link.children.length === 1 && label.type === "inlineCode" ? label.value : undefined
          const block = { type: "code", lang: code.language, meta: `title="${(filename ?? code.path).replaceAll('"', '&quot;')}" ${meta}`.trim(), value: code.value }
          return filename ? [block] : [child, block]
        }
        if (child.type === "blockquote") alert(child)
        if (child.type === "link" || child.type === "image") child.url = rewrite(child.url, child.type === "image")
        if (child.type === "html") child.value = child.value.replace(/\b(src|href)="([^"]+)"/g, (_, attribute, url) => `${attribute}="${rewrite(url, attribute === "src")}"`)
        if (child.type === "code" && child.lang === "dot") {
          return [{ type: "html", value: `<figure class="graphviz">${dotSvg(child.value)}</figure>` }]
        }
        if (child.type === "code" && child.lang === "mermaid") {
          const escaped = child.value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
          return [{ type: "html", value: `<pre class="mermaid">${escaped}</pre>` }]
        }
        walk(child)
        return [child]
      })
    }
    walk(tree)
  }
}

export function dependencies(page) {
  return [resolve(root, page.path), ...[...page.body.matchAll(/\]\(([^\s)]+) ["'(]source[\s"')]/g)]
    .map(([, url]) => target(url, resolve(root, page.path)).absolute)]
}
