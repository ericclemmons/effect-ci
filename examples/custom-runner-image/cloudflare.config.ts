import { bindings, defineConfig, defineContainer, exports } from "cf/config"

const workspace = defineContainer({
  name: "effect-ci-custom-runner-image-workspace",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "./Dockerfile" } },
})

export default defineConfig({
  worker: {
    name: "effect-ci-custom-runner-image",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-09-30",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      Workspace: bindings.durableObject({ worker: "effect-ci-custom-runner-image", exportName: "WorkspaceContainer" }),
      EFFECT_CI: bindings.workflow({ name: "effect-ci-custom-runner-image", worker: "effect-ci-custom-runner-image", exportName: "EffectCIWorkflow" }),
    },
    exports: {
      WorkspaceContainer: exports.durableObject({ storage: "sqlite", container: workspace }),
      EffectCIWorkflow: exports.workflow({ name: "effect-ci-custom-runner-image" }),
    },
  },
  containers: [workspace],
})
