// The homepage in a search result or a shared link. Its numbers are the use-case table's.
// X keeps a picture by its address: a changed picture gets a new name (scripts/home-card.mjs draws it).
import { whole } from "./examples-table"

export const title = "Effect CI: CI for Agentic Scale"
export const description = `Push straight to Effect CI, and a PR is ${whole.ratio}× faster than on GitHub Actions, at ${whole.cost} of the cost.`
export const image = "/ci-for-agentic-scale.png"
const alt = `CI for Agentic Scale. ${whole.ratio}× faster than GitHub Actions, at ${whole.cost} of the cost. Beside it Effect CI's logo, a white lightning bolt on orange.`
export const head = [
  { tag: "meta" as const, attrs: { property: "og:image:width", content: "1200" } },
  { tag: "meta" as const, attrs: { property: "og:image:height", content: "630" } },
  { tag: "meta" as const, attrs: { property: "og:image:alt", content: alt } },
  { tag: "meta" as const, attrs: { name: "twitter:image:alt", content: alt } },
]
