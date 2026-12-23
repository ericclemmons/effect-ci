import assert from "node:assert/strict";
import test from "node:test";
import { refuseUnreadableHosts, SecretProxy, secretHosts, secretPlaceholder, unreadableHosts } from "./secret-proxy.ts";

const placeholder = secretPlaceholder("GITHUB_TOKEN");
const proxy = (calls: Request[]) => new SecretProxy([{ name: "GITHUB_TOKEN", value: "ghp_private", hosts: ["api.github.com", "github.com"] }],
  async request => { calls.push(request); return new Response("ok"); });

test("the operator lists each secret's hosts; the host's own deploy hosts and malformed names never count", () => {
  assert.deepEqual(secretHosts({
    EFFECT_CI_SECRET_HOSTS_GITHUB_TOKEN: "api.github.com, GitHub.com github.com",
    EFFECT_CI_SECRET_HOSTS_CF: "api.cloudflare.com",
    EFFECT_CI_SECRET_HOSTS_BAD: "https://evil.example/ localhost",
    EFFECT_CI_SECRET_GITHUB_TOKEN: "ghp_private",
  }), { GITHUB_TOKEN: ["api.github.com", "github.com"] });
});

test("a list of hosts nobody can read is known as one, and setup refuses it", () => {
  const unreadable = ["https://api.example.com", "api.example.com/v1", "localhost", "*.example.com", "api.cloudflare.com", "", " "];
  for (const value of unreadable) {
    assert.deepEqual(unreadableHosts({ EFFECT_CI_SECRET_HOSTS_API_TOKEN: value }), ["API_TOKEN"], value);
    assert.throws(() => refuseUnreadableHosts({ EFFECT_CI_SECRET_HOSTS_API_TOKEN: value }), /^Error: EFFECT_CI_SECRET_HOSTS_API_TOKEN can't be used, so nothing was changed: .*\n  EFFECT_CI_SECRET_HOSTS_API_TOKEN="api\.example\.com"$/s);
  }
  // One that can be read still counts on the host; setup wants all of them right.
  const both = { EFFECT_CI_SECRET_HOSTS_API_TOKEN: "api.example.com https://other.example.com" };
  assert.deepEqual(unreadableHosts(both), []);
  assert.throws(() => refuseUnreadableHosts(both), /"https:\/\/other\.example\.com" isn't a plain host name/);
  const fine = { EFFECT_CI_SECRET_HOSTS_API_TOKEN: "API.example.com, other.example.com\n", EFFECT_CI_SECRET_RAW: "https://a-value.example/", EFFECT_CI_SECRET_HOST_NAME: "" };
  assert.deepEqual(unreadableHosts(fine), []);
  refuseUnreadableHosts(fine);
  // The deploy proxy keeps the Cloudflare token out of the container, whatever its list says.
  assert.deepEqual(unreadableHosts({ EFFECT_CI_SECRET_HOSTS_CLOUDFLARE_API_TOKEN: "api.cloudflare.com" }), []);
});

test("the placeholder becomes the secret only on HTTPS to the secret's own hosts", async () => {
  const calls: Request[] = [];
  await proxy(calls).fetch(new Request("https://api.github.com/user", { headers: { authorization: `Bearer ${placeholder}`, "x-other": "kept" } }));
  assert.equal(calls[0]!.headers.get("authorization"), "Bearer ghp_private");
  assert.equal(calls[0]!.headers.get("x-other"), "kept");
  assert.equal(calls[0]!.redirect, "manual", "a redirect never carries the secret on");
  // git: https://x-access-token:<placeholder>@github.com/… arrives as Basic credentials.
  await proxy(calls).fetch(new Request("https://github.com/acme/app.git/info/refs?service=git-upload-pack",
    { headers: { authorization: `Basic ${btoa(`x-access-token:${placeholder}`)}` } }));
  assert.equal(atob(calls[1]!.headers.get("authorization")!.slice(6)), "x-access-token:ghp_private");
  await proxy(calls).fetch(new Request(`https://api.github.com/search?token=${placeholder}`));
  assert.equal(new URL(calls[2]!.url).searchParams.get("token"), "ghp_private");
  // Anywhere else, the placeholder is all there is.
  for (const url of ["https://evil.example/", "http://api.github.com/user", "https://api.github.com:8443/user", "https://github.com.evil.example/"]) {
    await proxy(calls).fetch(new Request(url, { headers: { authorization: `Bearer ${placeholder}` } }));
    assert.equal(calls.at(-1)!.headers.get("authorization"), `Bearer ${placeholder}`, url);
  }
  assert.ok(calls.slice(3).every(call => !call.url.includes("ghp_private")));
});

test("a request body passes through unchanged", async () => {
  const calls: Request[] = [];
  await proxy(calls).fetch(new Request("https://api.github.com/graphql", { method: "POST", body: "{\"query\":\"q\"}",
    headers: { authorization: `Bearer ${placeholder}` } }));
  assert.equal(await calls[0]!.text(), "{\"query\":\"q\"}");
});
