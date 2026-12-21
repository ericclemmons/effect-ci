import { bindings, defineConfig, defineContainer, exports } from "cf/config"

const workspace = defineContainer({
  name: "effect-ci-matrix-workspace",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "../../packages/cloudflare/Dockerfile" } },
})

export default defineConfig({
  worker: {
    name: "effect-ci-matrix",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-09-30",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    env: {
      Workspace: bindings.durableObject({ worker: "effect-ci-matrix", exportName: "WorkspaceContainer" }),
      EFFECT_CI: bindings.workflow({ name: "effect-ci-matrix", worker: "effect-ci-matrix", exportName: "EffectCIWorkflow" }),
    },
    exports: {
      WorkspaceContainer: exports.durableObject({ storage: "sqlite", container: workspace }),
      EffectCIWorkflow: exports.workflow({ name: "effect-ci-matrix" }),
    },
  },
  containers: [workspace],
})
