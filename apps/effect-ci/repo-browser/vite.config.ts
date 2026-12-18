import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The host Worker serves this app from its own bundle, not from static assets:
// a Worker with assets loses `ctx.access`, which the host's Access check reads.
// So the build writes one file, dist/page.txt, that the Worker imports as text:
// `{ html, files }`, the page and every script and stylesheet by URL path.
// Code-highlighting grammars stay separate chunks the browser loads on demand.
const page: Plugin = {
  name: "effect-ci-page",
  enforce: "post",
  generateBundle(_options, bundle) {
    const files: Record<string, string> = {};
    let html = "";
    for (const [name, file] of Object.entries(bundle)) {
      if (name === "index.html" && file.type === "asset") html = String(file.source);
      else files[`/repos/${name}`] = file.type === "chunk" ? file.code : String(file.source);
      delete bundle[name];
    }
    this.emitFile({ type: "asset", fileName: "page.txt", source: JSON.stringify({ html, files }) });
  },
};

export default defineConfig({
  root: import.meta.dirname,
  base: "/repos/",
  plugins: [react(), tailwindcss(), page],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Fonts and images go inside the stylesheet, so every file is text.
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
  },
});
