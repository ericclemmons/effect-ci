import { bindings, defineConfig, defineContainer, exports } from "cf/config"

const workspace = defineContainer({
  name: "effect-ci-cache-policy-workspace",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "../../packages/cloudflare/Dockerfile" } },
})

export default defineConfig({
  worker: {
    name: "effect-ci-cache-policy",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-09-30",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      Workspace: bindings.durableObject({ worker: "effect-ci-cache-policy", exportName: "WorkspaceContainer" }),
      EFFECT_CI: bindings.workflow({ name: "effect-ci-cache-policy", worker: "effect-ci-cache-policy", exportName: "EffectCIWorkflow" }),
    },
    exports: {
      WorkspaceContainer: exports.durableObject({ storage: "sqlite", container: workspace }),
      EffectCIWorkflow: exports.workflow({ name: "effect-ci-cache-policy" }),
    },
  },
  containers: [workspace],
})
