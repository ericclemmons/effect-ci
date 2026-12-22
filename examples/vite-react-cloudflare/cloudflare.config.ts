import { defineConfig } from "cf/config";
import project from "./package.json" with { type: "json" };

export default defineConfig({
  worker: {
    name: project.name,
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-11-27",
    workersDev: true,
    assets: { notFoundHandling: "single-page-application" },
  },
});
