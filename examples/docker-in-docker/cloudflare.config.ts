import { bindings, defineConfig, defineContainer, exports } from "cf/config"

const workspace = defineContainer({
  name: "effect-ci-docker-in-docker-workspace",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "./Dockerfile" } },
})

export default defineConfig({
  worker: {
    name: "effect-ci-docker-in-docker",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-09-30",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      Workspace: bindings.durableObject({ worker: "effect-ci-docker-in-docker", exportName: "WorkspaceContainer" }),
      EFFECT_CI: bindings.workflow({ name: "effect-ci-docker-in-docker", worker: "effect-ci-docker-in-docker", exportName: "EffectCIWorkflow" }),
    },
    exports: {
      WorkspaceContainer: exports.durableObject({ storage: "sqlite", container: workspace }),
      EffectCIWorkflow: exports.workflow({ name: "effect-ci-docker-in-docker" }),
    },
  },
  containers: [workspace],
})
