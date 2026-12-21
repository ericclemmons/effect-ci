// effect-ci uses `cf` (cloudflare.config.ts, `cf dev`, `cf deploy`), never Wrangler.
// This fails on any file whose path or text names it, outside the allowlist below.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import test from "node:test"

const forbidden = new RegExp(["w", "rangler"].join(""), "i")

// Every entry says why it cannot change. Keep this list tiny.
const allowedFiles: Record<string, string> = {
  // Recorded live evidence: rewriting a receipt would falsify what ran.
  "apps/effect-ci/verification/oidc-shared-app.json": "recorded live evidence",
  "apps/effect-ci/verification/pnpm-cache/2026-11-03.md": "recorded live evidence",
  "apps/effect-ci/verification/pnpm-cache/github-oidc-2026-11-03.json": "recorded live evidence",
  "apps/github-actions-runner/verification/oidc/bootstrap.json": "recorded live evidence",
  "apps/github-actions-runner/verification/oidc/grants.json": "recorded live evidence",
  "apps/github-actions-runner/verification/oidc/integration.json": "recorded live evidence",
  "apps/github-actions-runner/verification/oidc/live.json": "recorded live evidence",
}

const allowedText: Record<string, string> = {
  // Cloudflare's container build tooling (the Vite plugin and Miniflare, under cf) reads this exact name.
  WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: "upstream environment variable name",
}

// apps/docs carries its own guard (landing page work); this one covers the rest of the repository.
const excluded = (path: string) => path.startsWith("apps/docs/") || path === "scripts/cf-only.test.ts"

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
  .split("\n").filter(path => path && !excluded(path) && existsSync(path) && statSync(path).isFile())

test("nothing outside the allowlist names Wrangler; use cf", () => {
  const hits: string[] = []
  for (const path of files) {
    if (forbidden.test(path)) { hits.push(`${path} (file name)`); continue }
    if (path in allowedFiles) continue
    let text = readFileSync(path, "utf8")
    for (const token of Object.keys(allowedText)) text = text.replaceAll(token, "")
    const lines = text.split("\n")
    lines.forEach((line, index) => { if (forbidden.test(line)) hits.push(`${path}:${index + 1}: ${line.trim().slice(0, 120)}`) })
  }
  assert.deepEqual(hits, [], "Replace with the cf equivalent (cloudflare.config.ts, cf dev, cf deploy) or delete it.")
})

test("every allowlisted file still exists and still needs its exception", () => {
  for (const path of Object.keys(allowedFiles))
    assert.ok(existsSync(path) && forbidden.test(readFileSync(path, "utf8")), `remove stale allowlist entry ${path}`)
})
