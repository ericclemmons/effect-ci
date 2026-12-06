import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { environmentCheckCache } from "./check-evidence.ts"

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
})
