import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [cloudflare()],
  server: { port: 8787 },
  // A deployed Worker has no import.meta.url; Vite's dev server sets one.
  define: { "import.meta.url": "undefined" },
})
