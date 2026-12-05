import assert from "node:assert/strict"
import test from "node:test"
import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkStringify from "remark-stringify"
import remarkGfm from "remark-gfm"
import { alert } from "../src/repository.mjs"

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
