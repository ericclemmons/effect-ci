import { bindings, defineConfig, defineContainer, exports } from "cf/config"

const workspace = defineContainer({
  name: "effect-ci-vite-plus-cache-workspace",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "../../packages/cloudflare/Dockerfile" } },
})

export default defineConfig({
  worker: {
    name: "effect-ci-vite-plus-cache",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-09-30",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      Workspace: bindings.durableObject({ worker: "effect-ci-vite-plus-cache", exportName: "WorkspaceContainer" }),
      EFFECT_CI: bindings.workflow({ name: "effect-ci-vite-plus-cache", worker: "effect-ci-vite-plus-cache", exportName: "EffectCIWorkflow" }),
    },
    exports: {
      WorkspaceContainer: exports.durableObject({ storage: "sqlite", container: workspace }),
      EffectCIWorkflow: exports.workflow({ name: "effect-ci-vite-plus-cache" }),
    },
  },
  containers: [workspace],
})
