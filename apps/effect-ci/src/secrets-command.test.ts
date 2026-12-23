import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runSecrets } from "../../../packages/cli/src/secrets.ts";
import { storedSecrets } from "./stored-secrets.ts";

const account = "0".repeat(32), origin = "https://my-host.example.invalid";

test("ci secrets sets, lists, replaces and removes a secret on the host's own Worker, and never says a value", async t => {
  const config = mkdtempSync(join(tmpdir(), "effect-ci-secrets-command-")), before = { ...process.env }, realFetch = globalThis.fetch;
  t.after(() => { rmSync(config, { recursive: true, force: true }); process.env = before; globalThis.fetch = realFetch; });
  mkdirSync(join(config, "effect-ci"));
  writeFileSync(join(config, "effect-ci", "my-host.env"), `EFFECT_CI_REMOTE_URL=${origin}\nCF_ACCESS_CLIENT_ID=id\nCF_ACCESS_CLIENT_SECRET=secret\n`);
  Object.assign(process.env, { XDG_CONFIG_HOME: config, CLOUDFLARE_API_TOKEN: "fixture-only", CLOUDFLARE_ACCOUNT_ID: account });
  delete process.env.EFFECT_CI_WORKER_NAME;

  /** The host's Worker secrets: what its deploy left there, one that `ci secrets` didn't write among them. */
  const worker: Record<string, string> = { EFFECT_CI_RECEIPT_KEY: "key", EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN: "deploy-canary", EFFECT_CI_SECRET_OLD: "old-canary" };
  let form: string | undefined = "hosts", answers = true, writes = 0;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input), method = init?.method ?? "GET";
    // As the host answers (standalone-worker.ts).
    if (url.origin === origin) return answers ? Response.json(Object.entries(storedSecrets(worker)).map(([name, { hosts }]) => ({ name, hosts }))) : new Response("", { status: 403 });
    const path = url.pathname.replace(`/client/v4/accounts/${account}/workers/scripts/`, "");
    if (path === "my-host/settings") return Response.json({ result: { bindings: [{ name: "EFFECT_CI_HOST_NAME", type: "plain_text", text: "my-host" }, ...(form ? [{ name: "EFFECT_CI_SECRETS", type: "plain_text", text: form }] : [])] } });
    if (path === "other/settings") return Response.json({ result: { bindings: [] } });
    if (path === "my-host/secrets" && method === "GET") return Response.json({ result: Object.keys(worker).map(name => ({ name, type: "secret_text" })) });
    if (path === "my-host/secrets" && method === "PUT") { writes++; const { name, text } = JSON.parse(String(init!.body)) as { name: string; text: string }; worker[name] = text; return Response.json({}); }
    if (path.startsWith("my-host/secrets/") && method === "DELETE") { writes++; delete worker[path.slice("my-host/secrets/".length)]; return Response.json({}); }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const ci = async (line: string, value = "", format: "text" | "json" = "text") => {
    const lines: string[] = [];
    let asked = 0;
    const failed = await runSecrets(line.split(" ").filter(Boolean), format, { log: text => { lines.push(text); }, value: async () => { asked++; return value; },
      host: name => ({ name: name ?? "my-host", asked: name !== undefined, own: "my-host" }) }).then(() => undefined, (error: Error) => error.message);
    const said = failed ?? lines.join("\n");
    assert.doesNotMatch(said, /canary/);
    return { said, failed: failed !== undefined, asked };
  };

  const set = await ci("set API_TOKEN --host API.example.com --host uploads.example.com --name my-host", "first-canary\n");
  assert.equal(set.said, `Set API_TOKEN on my-host. It goes only to api.example.com and uploads.example.com.\nIn a step: yield* CI.env("API_TOKEN")`);
  assert.deepEqual(storedSecrets(worker), { API_TOKEN: { value: "first-canary", hosts: ["api.example.com", "uploads.example.com"] } });
  assert.match((await ci("set API_TOKEN --host api.example.com --name my-host", " second canary")).said, /^Replaced API_TOKEN on my-host\. It goes only to api\.example\.com\.\nRuns that are going now, or start in the next few seconds, may still use the old one\.$/);
  assert.deepEqual(storedSecrets(worker), { API_TOKEN: { value: " second canary", hosts: ["api.example.com"] } });

  assert.equal((await ci("--name my-host")).said, "API_TOKEN  api.example.com\nOLD        not usable, so no step gets it: set it again\n\nEvery project on my-host can use them.");
  assert.deepEqual(JSON.parse((await ci("--name my-host", "", "json")).said), { ok: true, command: "secrets", host: "my-host", secrets: [{ name: "API_TOKEN", hosts: ["api.example.com"] }, { name: "OLD", hosts: [] }] });
  answers = false;
  assert.match((await ci("--name my-host")).said, /^API_TOKEN {2}\?\nOLD {8}\?\n\n\?: my-host didn't tell this computer where it may go\./);

  assert.match((await ci("remove OLD --name my-host")).said, /^Removed OLD from my-host\./);
  assert.match((await ci("remove API_TOKEN --name my-host")).said, /cancel it there\.$/);
  assert.deepEqual(Object.keys(worker), ["EFFECT_CI_RECEIPT_KEY", "EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN"]);
  assert.match((await ci("--name my-host")).said, /^No secrets on my-host\./);

  // Refused before anything is asked or written.
  const done = writes;
  for (const [line, why] of [
    ["set API_TOKEN --name my-host", /^Say where API_TOKEN may go\./],
    ["set API_TOKEN --host https://me:canary@api.example.com --name my-host", /^--host takes only a host name/],
    ["set API_TOKEN --host api.cloudflare.com --name my-host", /CI\.env\("CLOUDFLARE_API_TOKEN"\)/],
    ["set api-token --host api.example.com --name my-host", /only capital letters/],
    ["set HOST_DEPLOY_TOKEN --host api.example.com --name my-host", /a name the host uses itself/],
    ["set API_TOKEN canary --host api.example.com --name my-host", /^The value never goes on the command line/],
    ["set API_TOKEN=canary --host api.example.com --name my-host", /^The value never goes on the command line/],
    ["set API_TOKEN --host api.example.com", /^This project has no host yet/],
    ["remove HOST_DEPLOY_TOKEN --name my-host", /a name the host uses itself/],
    ["remove NONE --name my-host", /^NONE isn't set on my-host\./],
  ] as const) {
    const refused = await ci(line, "canary");
    assert.deepEqual([refused.failed, refused.asked], [true, 0], line);
    assert.match(refused.said, why);
  }
  // And for what came in.
  for (const [value, why] of [["", /^No value came in\./], ["https://discord.com/api/webhooks/1/canary", /^That is a whole address, and only its secret part is the secret\.[^]*with \$API_TOKEN where the secret part was[^]*ci secrets set API_TOKEN --host api\.example\.com$/],
    ["-----BEGIN KEY-----\ncanary", /^The value has a line break/], ["abc", /too short/]] as const) {
    const refused = await ci("set API_TOKEN --host api.example.com --name my-host", value);
    assert.equal(refused.failed, true);
    assert.match(refused.said, why);
  }
  assert.match((await ci("set API_TOKEN --host api.example.com --name other", "canary")).said, /^There is no Effect CI host other\./, "another Worker is never written to");
  form = undefined;
  assert.match((await ci("set API_TOKEN --host api.example.com --name my-host", "canary")).said, /^Host my-host is older than ci secrets\. Nothing was changed\. Update it first:\n {2}ci setup --name my-host$/);
  assert.equal(writes, done);
});
