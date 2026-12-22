import { defineConfig } from "cf/config"

import project from "./package.json" with { type: "json" }

export default defineConfig({
  worker: {
    name: project.name,
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-10-01",
  },
})
