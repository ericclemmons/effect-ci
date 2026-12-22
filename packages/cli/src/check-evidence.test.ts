import assert from "node:assert/strict"
import { setVariables } from "@effect-ci/ci/input-evidence-match"
import { createHash, generateKeyPairSync } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { environmentCheckCache, trustedEvidenceCheckCache, trustedRunner } from "./check-evidence.ts"

test("signed input evidence is wired from the environment, with no project code", t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-check-evidence-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" }, publicKeyEncoding: { format: "pem", type: "spki" },
  })
  writeFileSync(join(root, "public.pem"), publicKey)
  assert.equal(environmentCheckCache(root, {}), undefined)
  assert.ok(environmentCheckCache(root, { EFFECT_CI_CHECK_PUBLIC_KEY: publicKey }))
  assert.ok(environmentCheckCache(root, { EFFECT_CI_CHECK_PUBLIC_KEY: "public.pem", EFFECT_CI_CHECK_PRIVATE_KEY: privateKey }))
  assert.throws(() => environmentCheckCache(root, { EFFECT_CI_CHECK_PUBLIC_KEY: "missing.pem" }))
  // Only a GitHub Actions job with an OIDC identity signs; a laptop or agent with the key verifies only.
  const oidc = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t" }
  assert.equal(trustedRunner({ GITHUB_ACTIONS: "true", ...oidc }), true)
  for (const env of [{}, { GITHUB_ACTIONS: "true" }, oidc, { EFFECT_CI_HOST_WORKSPACE: "1" }]) assert.equal(trustedRunner(env), false)
})

test("in the host's container, verified evidence makes a matching check verified", async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-trusted-evidence-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "app.ts"), "export {}\n")
  const subject = { workflowId: "walkthrough", stepId: "lint", task: "lint", command: "vp run lint", scope: "inputs" as const }
  const evidence = { root: ".", inputs: { "app.ts": { type: "file" as const, sha256: createHash("sha256").update("export {}\n").digest("hex") } }, env: {}, set: setVariables(process.env), writes: [] }
  const cache = trustedEvidenceCheckCache([{ subject, evidence, agent: "agent", issuedAt: "2026-12-05T00:00:00.000Z" }])
  const request = (stepId: string) => ({
    command: "vp run lint", event: { _tag: "Push" as const, raw: { provider: "github" as const } }, stepId,
    trace: { tool: "vite-plus" as const, task: "lint" }, workflowId: "walkthrough", workspace: CI.Workspace.local(root),
  })
  assert.equal(await Effect.runPromise(cache.lookup(request("lint"))), true)
  // Another check never borrows this one's receipt.
  assert.equal(await Effect.runPromise(cache.lookup(request("typecheck"))), false)
  writeFileSync(join(root, "app.ts"), "export const tampered = true\n")
  assert.equal(await Effect.runPromise(cache.lookup(request("lint"))), false)
})

test("a target run (`effect-ci run lint`) and a full run share the check's receipts", async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-trusted-target-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const subject = { workflowId: "walkthrough", stepId: "lint", task: "lint", command: "vp run lint", scope: "inputs" as const }
  const cache = trustedEvidenceCheckCache([{ subject, evidence: { root: ".", inputs: {}, env: {}, set: setVariables(process.env), writes: [] }, agent: "agent", issuedAt: "now" }])
  const request = (workflowId: string) => ({
    command: "vp run lint", event: { _tag: "Push" as const, raw: { provider: "github" as const } }, stepId: "lint",
    trace: { tool: "vite-plus" as const, task: "lint" }, workflowId, workspace: CI.Workspace.local(root),
  })
  assert.equal(await Effect.runPromise(cache.lookup(request("walkthrough"))), true)
  assert.equal(await Effect.runPromise(cache.lookup(request("walkthrough/lint"))), true)
  assert.equal(await Effect.runPromise(cache.lookup(request("other"))), false)
})

test("a monorepo package never borrows a sibling package's receipt for the same check", async t => {
  // pnpm packages share one Vite+ workspace root, so evidence from packages/a and
  // packages/b both resolve to it, and their checks have the same subject.
  const root = mkdtempSync(join(tmpdir(), "effect-ci-sibling-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ["a", "b"]) mkdirSync(join(root, "packages", name), { recursive: true })
  writeFileSync(join(root, "packages/a/a.ts"), "export {}\n")
  const subject = { workflowId: "ci", stepId: "test", task: "test", command: "vp run test", scope: "inputs" as const }
  const inputs = { "packages/a/a.ts": { type: "file" as const, sha256: createHash("sha256").update("export {}\n").digest("hex") } }
  const lookup = (directory: string, evidence: Parameters<typeof trustedEvidenceCheckCache>[0][number]["evidence"]) =>
    Effect.runPromise(trustedEvidenceCheckCache([{ subject, evidence, agent: "host-run:a", issuedAt: "now" }]).lookup({
      command: "vp run test", event: { _tag: "Push" as const, raw: { provider: "github" as const } }, stepId: "test",
      trace: { tool: "vite-plus" as const, task: "test" }, workflowId: "ci", workspace: CI.Workspace.local(join(root, directory)),
    }))
  const fromA = { root: "../..", directory: "packages/a", inputs, env: {}, set: setVariables(process.env), writes: [] }
  assert.equal(await lookup("packages/a", fromA), true)
  assert.equal(await lookup("packages/b", fromA), false)
  // Evidence that does not say where it ran stands for the workspace root only.
  assert.equal(await lookup("packages/b", { root: "../..", inputs, env: {}, set: setVariables(process.env), writes: [] }), false)
})

test("a receipt for a pass that wrote files never skips the step: Vite+ restores what it wrote", async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-trusted-writes-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const subject = { workflowId: "ci", stepId: "build", task: "build", command: "vp run build", scope: "inputs" as const }
  const lookup = (writes?: ReadonlyArray<string>) => Effect.runPromise(trustedEvidenceCheckCache([{ subject,
    evidence: { root: ".", inputs: {}, env: {}, set: setVariables(process.env), ...(writes ? { writes } : {}) }, agent: "host-run:a", issuedAt: "now" }]).lookup({
    command: "vp run build", event: { _tag: "Push" as const, raw: { provider: "github" as const } }, stepId: "build",
    trace: { tool: "vite-plus" as const, task: "build" }, workflowId: "ci", workspace: CI.Workspace.local(root),
  }))
  assert.equal(await lookup([]), true)
  assert.equal(await lookup(["dist/app.js"]), false)
  // A receipt from before writes were recorded: unknown, so the step runs once and is signed again.
  assert.equal(await lookup(), false)
})
