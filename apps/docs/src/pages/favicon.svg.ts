import icon from "../../../effect-ci/assets/bolt-stack.svg?raw"

// Nimbus links /favicon.svg from every page.
export const GET = () => new Response(icon, { headers: { "content-type": "image/svg+xml" } })
