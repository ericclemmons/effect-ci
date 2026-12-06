// Container-only entrypoint. Project modules execute here, never in the host
// Worker. This installs no approval, signing, deployment or host-env capability.
// The SDK loader registers first: it strips types from the bundled workspace packages.
await import("./sdk-loader.ts")
const { loadTrustedEvidence } = await import("./check-evidence.ts")

// The host wrote the evidence of receipts it verified. Read it before any project
// module loads, then remove it.
loadTrustedEvidence(process.env.EFFECT_CI_TRUSTED_EVIDENCE)
delete process.env.EFFECT_CI_TRUSTED_EVIDENCE
await import("./effect-ci.ts")
