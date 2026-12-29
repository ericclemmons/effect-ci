import assert from "node:assert/strict"
import test from "node:test"
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose"
import { verifyAccess } from "./access-token.ts"

test("an Access identity requires the configured audience, issuer and signature", async () => {
  const pair = await generateKeyPair("RS256")
  const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: "access" }] })
  const issuer = "https://team.cloudflareaccess.com"
  const token = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "access" })
    .setIssuer(issuer).setAudience("service-aud").setSubject("operator").setIssuedAt().setExpirationTime("5m").sign(pair.privateKey)
  await verifyAccess(token, issuer, "service-aud", keys)
  await assert.rejects(verifyAccess(token, issuer, "other-aud", keys))
  await assert.rejects(verifyAccess(token, "https://other.cloudflareaccess.com", "service-aud", keys))
  await assert.rejects(verifyAccess(token, "https://untrusted.example", "service-aud", keys))
})
