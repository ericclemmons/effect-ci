import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { cloneHost } from "./project-host.ts"
import { readProjectRemote, resolveRemote } from "./remote-config.ts"

test("fresh project loads its endpoint but never credentials or arbitrary environment", () => {
  const root = mkdtempSync(join(tmpdir(), "ci-remote-config-"))
  try {
    writeFileSync(join(root, ".env"), 'EFFECT_CI_REMOTE_URL="https://ci.example/demo"\nNODE_OPTIONS=never-load-this\n')
    assert.deepEqual(readProjectRemote(root), { url: "https://ci.example/demo" })
    assert.equal(process.env.NODE_OPTIONS === "never-load-this", false)
    writeFileSync(join(root, ".env.local"), "EFFECT_CI_REMOTE_URL=https://local.example/demo\n", { mode: 0o600 })
    const project = readProjectRemote(root)
    assert.deepEqual(resolveRemote({}, undefined, project), { url: "https://local.example/demo", token: undefined })
    assert.deepEqual(resolveRemote({ EFFECT_CI_REMOTE_URL: "https://other.example" }, undefined, project), { url: "https://other.example", token: undefined })
    writeFileSync(join(root, ".env.local"), "EFFECT_CI_REMOTE_TOKEN=local-credential\n")
    assert.deepEqual(readProjectRemote(root), { url: "https://ci.example/demo" })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("explicit settings and private profile precede public project defaults", () => {
  const profile = { url: "https://private.example/demo", token: "profile-token" }
  const project = { url: "https://project.example/demo" }
  assert.deepEqual(resolveRemote({}, profile, project), profile)
  assert.deepEqual(resolveRemote({ EFFECT_CI_REMOTE_URL: "https://override.example", EFFECT_CI_REMOTE_TOKEN: "explicit" }, profile, project), { url: "https://override.example", token: "explicit" })
})

// #839: `ci push` from a clone of one host pushed to the logged-in host instead (and created a repo there).
test("a clone whose origin is a host's Git URL talks to that host, not the logged-in one", () => {
  assert.equal(cloneHost("https://scratch.example.workers.dev/git/rp.git"), "https://scratch.example.workers.dev")
  assert.equal(cloneHost("https://github.com/acme/rp.git"), undefined)
  assert.equal(cloneHost("git@github.com:acme/rp.git"), undefined)
  assert.equal(cloneHost(undefined), undefined)
  const clone = cloneHost("https://scratch.example.workers.dev/git/rp.git")
  const user = { remoteUrl: "https://logged-in.example.workers.dev" }
  assert.equal(resolveRemote({}, undefined, {}, user, clone).url, "https://scratch.example.workers.dev")
  // An explicit EFFECT_CI_REMOTE_URL still wins; a profile's token never follows another host.
  assert.equal(resolveRemote({ EFFECT_CI_REMOTE_URL: "https://explicit.example" }, undefined, {}, user, clone).url, "https://explicit.example")
  assert.equal(resolveRemote({}, { url: "https://logged-in.example.workers.dev", token: "t" }, {}, user, clone).token, undefined)
  assert.equal(resolveRemote({}, undefined, {}, user).url, "https://logged-in.example.workers.dev")
})
