import { resolve, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkStringify from "remark-stringify"
import remarkGfm from "remark-gfm"
import type { Loader } from "astro/loaders"
import { alertCallouts, codeTabs, dependencies, mermaidSvg, pages, repository, repositoryMarkdown, root } from "./repository.mjs"

export function readmes(): Loader {
  return {
    name: "collocated-readmes",
    async load({ config, store, parseData, renderMarkdown, watcher, logger }) {
      let watched = new Set<string>()
      async function sync() {
        const documents = pages()
        store.clear()
        watched = new Set(documents.flatMap(dependencies))
        watcher?.add([...watched])
        const processor = unified().use(remarkParse).use(remarkGfm).use(repositoryMarkdown).use(remarkStringify)
        // Markdown exports keep "> **Tip:** …" and plain fences; the HTML page draws callouts and tabs.
        const html = unified().use(remarkParse).use(remarkGfm).use(alertCallouts).use(codeTabs).use(remarkStringify)
        for (const page of documents) {
          const data = await parseData({ id: page.id, data: {
            title: page.id === "install" ? "Install" : page.title,
            searchable: page.id !== "examples/demo",
            // The homepage is a landing page: full width, no sidebar; the docs sit behind it.
            ...(page.id === "index" ? { mode: "custom" } : { banner: { content: "Prototype. CI experiments by Eric Clemmons." } }),
            sourceUrl: `${repository}/edit/main/${page.path}`,
          } })
          let body = page.body.replace(/^# .+\r?\n/m, "")
          if (page.id === "install") body = body.replace(/^## Features\n[\s\S]*?(?=^## )/m, "")
          const filePath = resolve(root, page.path)
          body = String(await processor.process({ value: body, path: filePath }))
          const rendered = await renderMarkdown(String(await html.process(body)), { fileURL: pathToFileURL(filePath) })
          store.set({ id: page.id, data, body, filePath: relative(fileURLToPath(config.root), filePath),
            rendered: { ...rendered, html: mermaidSvg(rendered.html) } })
        }
        logger.info(`Loaded ${documents.length} collocated documents`)
      }
      await sync()
      watcher?.on("change", async (path) => { if (watched.has(path)) await sync() })
      watcher?.on("unlink", async (path) => { if (watched.has(path)) await sync() })
      watcher?.on("add", async (path) => {
        if (path.startsWith(root) && path.endsWith("README.md") && !path.includes("node_modules")) await sync()
      })
    },
  }
}
