import { bindings, defineConfig, exports } from "cf/config";
export default defineConfig(({ mode }) => ({
  worker: {
    name: "effect-ci-containerless-site",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-10-07",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: false,
    // `cf dev` verifies the revision it serves itself; deployments use the public origin.
    env: { LOADER: bindings.workerLoader(), ...(mode === "development" ? { SITE_ORIGIN: bindings.text("http://localhost:8787") } : {}) },
    exports: {
      SiteRevisions: exports.durableObject({ storage: "sqlite" }),
      ContainerlessSiteWorkflow: exports.workflow({ name: "effect-ci-containerless-site-build" }),
    },
  },
}));
