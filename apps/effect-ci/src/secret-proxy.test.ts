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
  assert.throws(() => refuseUnreadableHosts(both), /it holds something that isn't a plain host name/);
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

const service = (answer: (request: Request) => Response | Promise<Response>, ...secrets: ReadonlyArray<readonly [name: string, value: string, ...hosts: string[]]>) => {
  const calls: Request[] = [];
  return { calls, proxy: new SecretProxy(secrets.map(([name, value, ...hosts]) => ({ name, value, hosts })), async request => { calls.push(request); return answer(request); }) };
};
const ok = () => new Response("ok");

test("every header and the address get the value, written as an address needs it", async () => {
  const { calls, proxy } = service(ok, ["KEY", "a+b/c?d", "api.example.com"], ["COPIED", "abc%3D", "chat.example.com"]);
  const key = secretPlaceholder("KEY"), copied = secretPlaceholder("COPIED");
  await proxy.fetch(new Request(`https://api.example.com/hooks/${key}/send?key=${key}&x=1`, { headers: { "x-api-key": key, authorization: `Basic ${btoa(`${key}:`)}` } }));
  assert.equal(calls[0]!.headers.get("x-api-key"), "a+b/c?d");
  assert.equal(calls[0]!.headers.get("authorization"), `Basic ${btoa("a+b/c?d:")}`);
  assert.equal(new URL(calls[0]!.url).pathname, "/hooks/a+b/c%3Fd/send");
  assert.equal(new URL(calls[0]!.url).searchParams.get("key"), "a+b/c?d");
  await proxy.fetch(new Request(`https://chat.example.com/v1/messages?token=${copied}`));
  assert.equal(calls[1]!.url, "https://chat.example.com/v1/messages?token=abc%3D", "copied from an address: not encoded twice");
});

test("API and API_KEY never mix, whichever comes first", async () => {
  for (const names of [["API", "API_KEY"], ["API_KEY", "API"]]) {
    const { calls, proxy } = service(ok, ...names.map(name => [name, `value of ${name}`, "api.example.com"] as const));
    for (const name of names) await proxy.fetch(new Request("https://api.example.com/", { headers: { authorization: `Bearer ${secretPlaceholder(name)}` } }));
    assert.deepEqual(calls.map(call => call.headers.get("authorization")), names.map(name => `Bearer value of ${name}`));
  }
});

test("a body passes through unchanged, with its length, and the output says why the placeholder stayed", async () => {
  const { calls, proxy } = service(async request => new Response(await request.clone().text()), ["API_TOKEN", "the-value", "api.example.com"]);
  const body = JSON.stringify({ token: secretPlaceholder("API_TOKEN") }), halves = [body.slice(0, 20), body.slice(20)].map(text => new TextEncoder().encode(text));
  const stream = new ReadableStream({ pull: controller => { const next = halves.shift(); if (next) controller.enqueue(next); else controller.close(); } });
  assert.equal(await (await proxy.fetch(new Request("https://api.example.com/", { method: "POST", body: stream, duplex: "half" } as RequestInit))).text(), body);
  assert.equal(calls.length, 1);
  assert.deepEqual(proxy.notes(false), ["API_TOKEN was in the body of a request to api.example.com, where it stays a placeholder. The host puts the real value only in headers and in the address."]);
});

test("the output names a secret that went to a host it isn't for, and one that a failed command never sent", async () => {
  const { calls, proxy } = service(ok, ["API_TOKEN", "the-value", "api.example.com"], ["OTHER", "other-value", "other.example.com"]);
  assert.deepEqual(proxy.notes(false), []);
  await proxy.fetch(new Request("https://other.example.com/", { headers: { authorization: `Bearer ${secretPlaceholder("API_TOKEN")}` } }));
  assert.equal(calls[0]!.headers.get("authorization"), `Bearer ${secretPlaceholder("API_TOKEN")}`);
  const [wrongHost, unused, ...more] = proxy.notes(true);
  assert.match(wrongHost!, /^API_TOKEN went to other\.example\.com as a placeholder: it may only go to api\.example\.com\. To let it go to another host too: /);
  assert.match(unused!, /^OTHER is a placeholder in this step, and no request took it to other\.example\.com over HTTPS\. /);
  assert.deepEqual(more, []);
  assert.doesNotMatch(proxy.notes(true).join(), /the-value|other-value/);
});

test("a redirect never carries the value on, even when the service puts it in the address it sends back", async () => {
  const value = "a+b/c=";
  const { calls, proxy } = service(request => Response.redirect(`https://elsewhere.example.com/?from=${encodeURIComponent(request.url)}&key=${encodeURIComponent(value).toLowerCase()}`, 302), ["KEY", value, "api.example.com"]);
  const answer = await proxy.fetch(new Request(`https://api.example.com/hooks/${secretPlaceholder("KEY")}`));
  assert.equal(answer.status, 302);
  const next = answer.headers.get("location")!;
  assert.match(next, /^https:\/\/elsewhere\.example\.com\//);
  for (const form of [value, encodeURIComponent(value), encodeURIComponent(value).toLowerCase(), "a%2Bb%2Fc", "a+b/c"]) assert.ok(!next.includes(form), next);
  assert.ok(next.includes(secretPlaceholder("KEY")));
  // The client follows it: that host gets the placeholder.
  await proxy.fetch(new Request(next, { headers: { authorization: `Bearer ${secretPlaceholder("KEY")}` } }));
  assert.equal(calls[1]!.headers.get("authorization"), `Bearer ${secretPlaceholder("KEY")}`);
  assert.equal(calls[1]!.url, next);
});
