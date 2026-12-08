#!/usr/bin/env node

// A global install defers to the project's own effect-ci before anything loads.
import { deferToLocalCli } from "./local-cli.ts"
import "./sdk-loader.ts"

const local = deferToLocalCli()
if ("exitCode" in local) process.exit(local.exitCode)

// On an Effect CI host, the host writes the evidence of receipts it signed and
// verified, and names the file here. Read it before any project module loads, then
// remove it. Never set this yourself: it vouches for the evidence it lists.
if (process.env.EFFECT_CI_TRUSTED_EVIDENCE) {
  const { loadTrustedEvidence } = await import("./check-evidence.ts")
  loadTrustedEvidence(process.env.EFFECT_CI_TRUSTED_EVIDENCE)
  delete process.env.EFFECT_CI_TRUSTED_EVIDENCE
}

const { runCli } = await import("./index.ts")

await runCli(local.args)
