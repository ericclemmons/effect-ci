import assert from "node:assert/strict";
import test from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { accessIssuerFromLogin, gitToken, verifyGitSignIn } from "./git-auth.ts";

const issuer = "https://acme.cloudflareaccess.com";
const aud = "a".repeat(64);
const team = await generateKeyPair("RS256");
const stranger = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(team.publicKey), kid: "team", alg: "RS256" }] });
const fetched: string[] = [];
const keys = (from: string) => (fetched.push(from), jwks);

const jwt = (claims: Record<string, unknown> = {}, options: { key?: CryptoKey; iss?: string; aud?: string; exp?: string | number } = {}) =>
  new SignJWT({ email: "eric@example.com", ...claims }).setProtectedHeader({ alg: "RS256", kid: "team" })
    .setIssuer(options.iss ?? issuer).setAudience(options.aud ?? aud).setIssuedAt().setExpirationTime(options.exp ?? "1h")
    .sign(options.key ?? team.privateKey);

const basic = (password: string, user = "effect-ci") =>
  new Request("https://host.example/git/app.git/info/refs?service=git-upload-pack",
    { headers: { authorization: `Basic ${btoa(`${user}:${password}`)}` } });
const environment = { EFFECT_CI_ACCESS_AUD: aud, EFFECT_CI_ACCESS_ISSUER: issuer };

test("Git's Basic password, a Bearer token, or Access's header is the token", () => {
  assert.equal(gitToken(basic("secret")), "secret");
  assert.equal(gitToken(basic("a:b")), "a:b");
  assert.equal(gitToken(new Request("https://h", { headers: { authorization: "Bearer xyz" } })), "xyz");
  assert.equal(gitToken(new Request("https://h", { headers: { "cf-access-token": "jwt" } })), "jwt");
  assert.equal(gitToken(basic("")), undefined);
  assert.equal(gitToken(new Request("https://h")), undefined);
});

test("an Access JWT for this host's application signs in", async () => {
  assert.deepEqual(await verifyGitSignIn(basic(await jwt()), environment, keys), { ok: true, identity: "eric@example.com" });
  assert.deepEqual(await verifyGitSignIn(basic(await jwt({ email: undefined, common_name: "abc.access" })), environment, keys),
    { ok: true, identity: "service-token:abc.access" });
  assert.equal(fetched.at(-1), issuer);
});

test("a JWT for another application, signed by another key, or expired does not", async () => {
  assert.deepEqual(await verifyGitSignIn(basic(await jwt({}, { aud: "b".repeat(64) })), environment, keys), { ok: false, reason: "the token did not verify" });
  assert.deepEqual(await verifyGitSignIn(basic(await jwt({}, { key: stranger.privateKey })), environment, keys), { ok: false, reason: "the token did not verify" });
  assert.deepEqual(await verifyGitSignIn(basic(await jwt({}, { exp: Math.floor(Date.now() / 1000) - 60 })), environment, keys), { ok: false, reason: "the token expired" });
  // Only the pinned team is asked for keys: another team's token, even for the same audience, is refused.
  const before = fetched.length;
  assert.deepEqual(await verifyGitSignIn(basic(await jwt({}, { iss: "https://evil.example" })), environment, keys), { ok: false, reason: "not this host's Access token" });
  assert.deepEqual(await verifyGitSignIn(basic(await jwt({}, { iss: "https://other-team.cloudflareaccess.com" })), environment, keys), { ok: false, reason: "not this host's Access token" });
  assert.equal(fetched.length, before);
  // Presence is not enough.
  assert.deepEqual(await verifyGitSignIn(basic("not-a-jwt"), environment, keys), { ok: false, reason: "not a host token" });
  assert.deepEqual(await verifyGitSignIn(new Request("https://h"), environment, keys), { ok: false, reason: "no credentials" });
});

test("the host API token signs in; JWTs need the host's audience configured", async () => {
  const api = { EFFECT_CI_API_TOKEN: "api-secret" };
  assert.deepEqual(await verifyGitSignIn(basic("api-secret"), api, keys), { ok: true, identity: "api-token" });
  assert.deepEqual(await verifyGitSignIn(new Request("https://h", { headers: { authorization: "Bearer api-secret" } }), api, keys), { ok: true, identity: "api-token" });
  assert.deepEqual(await verifyGitSignIn(basic("api-secreT"), api, keys), { ok: false, reason: "this host has no Access application" });
  assert.deepEqual(await verifyGitSignIn(basic(await jwt()), api, keys), { ok: false, reason: "this host has no Access application" });
  // Without the pinned issuer (a host not yet redeployed), JWTs are refused rather than trusted by pattern.
  assert.deepEqual(await verifyGitSignIn(basic(await jwt()), { EFFECT_CI_ACCESS_AUD: aud }, keys), { ok: false, reason: "this host has no Access application" });
});

test("setup reads the issuer from Access's login redirect", () => {
  assert.equal(accessIssuerFromLogin("https://acme.cloudflareaccess.com/cdn-cgi/access/login/host.example?kid=abc"), issuer);
  assert.equal(accessIssuerFromLogin("https://acme.cloudflareaccess.com/other"), undefined);
  assert.equal(accessIssuerFromLogin("https://evil.example/cdn-cgi/access/login/host.example"), undefined);
  assert.equal(accessIssuerFromLogin(null), undefined);
});
