import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The host Worker serves this app from its own bundle, not from static assets:
// a Worker with assets loses `ctx.access`, which the host's Access check reads.
// So the build writes one file, dist/page.txt, that the Worker imports as text:
// `{ html, run, files }`: the repository browser, a run's page, and every script and stylesheet by URL path.
// Code-highlighting grammars and diagram types stay separate chunks the browser
// loads on demand. It reads the written bundle, after Vite's own post-processing
// (preload helpers) has run.
const page: Plugin = {
  name: "effect-ci-page",
  writeBundle(options, bundle) {
    const files: Record<string, string> = {};
    let html = "", run = "";
    for (const [name, file] of Object.entries(bundle)) {
      if (name === "index.html" && file.type === "asset") html = String(file.source);
      else if (name === "run.html" && file.type === "asset") run = String(file.source);
      else files[`/repos/${name}`] = file.type === "chunk" ? file.code : String(file.source);
      rmSync(join(options.dir!, name));
    }
    rmSync(join(options.dir!, "assets"), { recursive: true, force: true });
    writeFileSync(join(options.dir!, "page.txt"), JSON.stringify({ html, run, files }));
  },
};

export default defineConfig({
  root: import.meta.dirname,
  base: "/repos/",
  plugins: [react(), tailwindcss(), page],
  build: {
    outDir: "dist",
    rollupOptions: { input: ["index.html", "run.html"].map(name => join(import.meta.dirname, name)) },
    emptyOutDir: true,
    // Fonts and images go inside the stylesheet, so every file is text.
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    // React, Kumo and the block are one entry chunk, about 1.2 MB.
    chunkSizeWarningLimit: 2000,
  },
});
