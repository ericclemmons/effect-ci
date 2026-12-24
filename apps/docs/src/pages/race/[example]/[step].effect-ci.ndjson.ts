// The events behind each race's Effect CI side, as measured: anyone can read every timestamp.
import type { APIRoute } from "astro"
const files = import.meta.glob<string>("../../../data/race/*/*.effect-ci.ndjson", { eager: true, query: "?raw", import: "default" })
export const getStaticPaths = () => Object.entries(files).map(([path, body]) => {
  const [, example, step] = path.match(/race\/([^/]+)\/(.+)\.effect-ci\.ndjson$/)!
  return { params: { example, step }, props: { body } }
})
export const GET: APIRoute = ({ props }) => new Response(props.body as string, { headers: { "content-type": "application/x-ndjson" } })
