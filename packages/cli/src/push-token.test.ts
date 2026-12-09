import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { artifactsPushToken } from "./push.ts"

const target = { remote: "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/ns/app.git", namespace: "ns", repo: "app" }

test("an Artifacts push token is minted once per machine and repository, then reused", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-token-"))
  const mints = join(dir, "mints")
  writeFileSync(mints, "")
  // A fake `cf` that records each mint and returns a token valid for 30 days.
  writeFileSync(join(dir, "cf"), `#!/bin/sh\necho x >> "${mints}"\nprintf '{"plaintext":"token-%s","expires_at":"%s"}' "$(wc -l < "${mints}" | tr -d ' ')" "${new Date(Date.now() + 30 * 864e5).toISOString()}"\n`)
  chmodSync(join(dir, "cf"), 0o755)
  const saved = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, EFFECT_CI_ARTIFACTS_TOKEN: process.env.EFFECT_CI_ARTIFACTS_TOKEN }
  process.env.PATH = `${dir}:${process.env.PATH}`
  process.env.XDG_CONFIG_HOME = dir
  delete process.env.EFFECT_CI_ARTIFACTS_TOKEN
  try {
    assert.deepEqual(artifactsPushToken(target), { token: "token-1", cached: false })
    assert.deepEqual(artifactsPushToken(target), { token: "token-1", cached: true }, "the second push reuses it")
    assert.equal(statSync(join(dir, "effect-ci", "artifacts-tokens.json")).mode & 0o777, 0o600)
    assert.deepEqual(artifactsPushToken(target, true), { token: "token-2", cached: false }, "a rejected push mints a fresh one")
    assert.deepEqual(artifactsPushToken({ ...target, remote: target.remote.replace("app", "other"), repo: "other" }).cached, false,
      "each repository has its own token")
    assert.equal(readFileSync(mints, "utf8").trim().split("\n").length, 3)
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value
  }
})
