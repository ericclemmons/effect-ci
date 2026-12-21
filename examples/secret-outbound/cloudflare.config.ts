import { bindings, defineConfig, defineContainer, exports } from "cf/config"

const workspace = defineContainer({
  name: "effect-ci-secret-outbound-workspace",
  schedulingPolicy: "durable-object",
  images: { workspace: { dockerfile: "../custom-runner-image/Dockerfile" } },
})

export default defineConfig({
  worker: {
    name: "effect-ci-secret-outbound",
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-10-07",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      EFFECT_CI: bindings.workflow({ name: "effect-ci-secret-outbound", worker: "effect-ci-secret-outbound", exportName: "SecretOutboundWorkflow" }),
    },
    exports: {
      SecretWorkspaceContainer: exports.durableObject({ storage: "sqlite", container: workspace }),
      CredentialVault: exports.durableObject({ storage: "sqlite" }),
      SecretOutboundWorkflow: exports.workflow({ name: "effect-ci-secret-outbound" }),
    },
  },
  containers: [workspace],
})
