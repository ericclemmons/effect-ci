import { bindings, defineConfig, defineContainer, exports } from "cf/config"

const workspace = defineContainer({
  name: "effect-ci-cloudflare-runner-workspace",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "../../packages/cloudflare/Dockerfile" } },
})

export default defineConfig({
  worker: {
    name: "effect-ci-cloudflare-runner",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-09-30",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      Workspace: bindings.durableObject({ worker: "effect-ci-cloudflare-runner", exportName: "WorkspaceContainer" }),
      EFFECT_CI: bindings.workflow({ name: "effect-ci-cloudflare-runner", worker: "effect-ci-cloudflare-runner", exportName: "EffectCIWorkflow" }),
    },
    exports: {
      WorkspaceContainer: exports.durableObject({ storage: "sqlite", container: workspace }),
      EffectCIWorkflow: exports.workflow({ name: "effect-ci-cloudflare-runner" }),
    },
  },
  containers: [workspace],
})
