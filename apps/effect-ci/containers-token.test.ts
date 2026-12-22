import assert from "node:assert/strict";
import test from "node:test";
import { containersTokenAllowed } from "./containers-token.ts";
import { runEnvironment } from "./src/deploy-credentials.ts";
import { readdirSync, readFileSync } from "node:fs";

const account = "a".repeat(32);
const answer = (status: number) => (async () => new Response("{}", { status })) as unknown as typeof fetch;

test("a login that can manage account tokens gets the Containers token", async () => {
  const lines: string[] = [];
  assert.equal(await containersTokenAllowed("t", account, false, line => lines.push(line), answer(200)), true);
  assert.deepEqual(lines, []);
});

test("a login that can't still deploys, and setup prints the exact fix", async () => {
  const lines: string[] = [];
  assert.equal(await containersTokenAllowed("t", account, false, line => lines.push(line), answer(403)), false);
  assert.match(lines.join("\n"), /cf auth login --force/);
});

test("an expired login fails before deploying", async () => {
  await assert.rejects(containersTokenAllowed("t", account, false, () => {}, answer(401)), /expired or invalid/);
});

test("the Containers token never reaches a step container's environment, even a landed main run's", async () => {
  const host = { CLOUDFLARE_CONTAINERS_TOKEN: "containers-secret", EFFECT_CI_DEPLOY_ACCOUNT_ID: account };
  const fetcher = (async () => { throw Error("no Cloudflare calls") }) as unknown as typeof fetch;
  const env = await runEnvironment(host, { instanceId: "run-1", ref: "refs/heads/main", landed: true }, fetcher);
  assert.deepEqual(env, { EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main" });
  // Host secrets (EFFECT_CI_SECRET_*) are the only other Worker values a step gets; the token
  // is read in one place, containersToken(), which the host uses for its own API calls.
  const readers = readdirSync(new URL("./src", import.meta.url)).filter(file => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".fixture.ts"))
    .filter(file => readFileSync(new URL(`./src/${file}`, import.meta.url), "utf8").includes("CLOUDFLARE_CONTAINERS_TOKEN"));
  assert.deepEqual(readers, ["deploy-credentials.ts"]);
});
