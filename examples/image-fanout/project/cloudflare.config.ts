import { defineConfig } from "cf/config"

export default defineConfig({
  worker: {
    name: "image-fanout-project",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-09-30",
  },
})
