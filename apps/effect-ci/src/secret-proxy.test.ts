import assert from "node:assert/strict";
import test from "node:test";
import { SecretProxy, secretPlaceholder } from "./secret-proxy.ts";
import { storedSecret, storedSecrets } from "./stored-secrets.ts";

const placeholder = secretPlaceholder("GITHUB_TOKEN");
const proxy = (calls: Request[]) => new SecretProxy([{ name: "GITHUB_TOKEN", value: "ghp_private", hosts: ["api.github.com", "github.com"] }],
  async request => { calls.push(request); return new Response("ok"); });

test("a secret is only what `ci secrets` stored: a value and the hosts it may go to", () => {
  const stored = { value: "ghp_private", hosts: ["api.github.com", "github.com"] };
  assert.deepEqual(storedSecrets({ EFFECT_CI_SECRET_GITHUB_TOKEN: JSON.stringify(stored), EFFECT_CI_SECRET_RAW: "a raw value", EFFECT_CI_BUDGET: JSON.stringify(stored) }), { GITHUB_TOKEN: stored });
  for (const text of [undefined, "", "null", "[]", '{"value":"x"}', '{"value":"","hosts":["api.github.com"]}', '{"value":"x","hosts":[]}', '{"value":"x","hosts":["https://api.github.com"]}',
    '{"value":"x","hosts":["api.github.com","localhost"]}', '{"value":"x","hosts":["api.cloudflare.com"]}']) assert.equal(storedSecret(text), undefined, String(text));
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
  assert.match(wrongHost!, /^API_TOKEN went to other\.example\.com as a placeholder: it may only go to api\.example\.com\. To let it go to another host too, set it again: ci secrets set API_TOKEN --host api\.example\.com --host <other host>$/);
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
