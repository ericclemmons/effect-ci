import assert from "node:assert/strict"
import test from "node:test"
import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkStringify from "remark-stringify"
import remarkGfm from "remark-gfm"
import { alert, alertCallouts, codeTabs } from "../src/repository.mjs"

const render = (markdown) => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(() => (tree) => {
    for (const node of tree.children) if (node.type === "blockquote") alert(node)
  }).use(remarkStringify)
  return String(processor.processSync(markdown))
}

test("GitHub alert markers render as a bold label on the docs site", () => {
  assert.equal(render("> [!IMPORTANT]\n> Wrap plugins in `lazyPlugins`.\n"), "> **Important:** Wrap plugins in `lazyPlugins`.\n")
  assert.equal(render("> [!TIP]\n>\n> ```sh\n> vp check\n> ```\n"), "> **Tip:**\n>\n> ```sh\n> vp check\n> ```\n")
  assert.equal(render("> Plain quote.\n"), "> Plain quote.\n")
})

test("the HTML page draws each alert as a callout of its kind", () => {
  const html = (markdown) => String(unified().use(remarkParse).use(remarkGfm).use(alertCallouts).use(remarkStringify).processSync(render(markdown)))
  assert.equal(html("> [!TIP]\n> Run `ci run build`.\n"),
    "<div class=\"markdown-alert markdown-alert-tip\">\n\n**Tip:** Run `ci run build`.\n\n</div>\n")
  assert.equal(html("> Plain quote.\n"), "> Plain quote.\n")
})

test("consecutive fences with tab labels become one tab group on the HTML page", () => {
  const html = String(unified().use(remarkParse).use(remarkGfm).use(codeTabs).use(remarkStringify)
    .processSync('```console tab="Human"\n$ ci list\n```\n\n```console tab="Agent"\n$ AI_AGENT=1 ci list\n```\n'))
  assert.equal([...html.matchAll(/data-nb-tab-label="([^"]+)"/g)].map(([, label]) => label).join(","), "Human,Agent")
  assert.equal([...html.matchAll(/data-nb-tabs data-slot/g)].length, 1)
  assert.match(html, /```console\n\$ ci list\n```/)
  assert.doesNotMatch(html, /tab="/)
})
