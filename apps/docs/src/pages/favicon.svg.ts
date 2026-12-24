import icon from "../../../effect-ci/assets/bolt-stack.svg?raw"

export const prerender = true

// Browsers and link previews ask for this address on their own.
export const GET = () => new Response(icon, { headers: { "Content-Type": "image/svg+xml" } })
