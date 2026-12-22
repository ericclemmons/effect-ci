import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostBudget, type BudgetStatus } from "../budget.ts";
import { parseBudget } from "./spend.ts";

const account = "0".repeat(32), origin = "https://my-host.example.invalid";

test("ci setup --budget writes one secret on the host's own Worker, and only when it changes", async t => {
  const config = mkdtempSync(join(tmpdir(), "effect-ci-budget-")), before = { ...process.env }, realFetch = globalThis.fetch;
  t.after(() => { rmSync(config, { recursive: true, force: true }); process.env = before; globalThis.fetch = realFetch; });
  mkdirSync(join(config, "effect-ci"));
  for (const host of ["my-host", "other"]) writeFileSync(join(config, "effect-ci", `${host}.env`), `EFFECT_CI_REMOTE_URL=${origin}\nCF_ACCESS_CLIENT_ID=id\nCF_ACCESS_CLIENT_SECRET=secret\n`);
  Object.assign(process.env, { XDG_CONFIG_HOME: config, CLOUDFLARE_API_TOKEN: "fixture-only", CLOUDFLARE_ACCOUNT_ID: account });

  let status: BudgetStatus | undefined = { used: 3, since: 1, resets: 2, calendar: true }, subscriptions = true;
  const writes: Array<{ path: string; body: { name: string; type: string; text: string } }> = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === origin) {
      assert.equal(url.pathname, "/budget");
      assert.equal(new Headers(init?.headers).get("CF-Access-Client-Secret"), "secret");
      return status ? Response.json(status) : new Response("Not found", { status: 404 });
    }
    assert.equal(url.hostname, "api.cloudflare.com");
    const path = url.pathname.replace(`/client/v4/accounts/${account}`, "");
    if (init?.method && init.method !== "GET") { writes.push({ path, body: JSON.parse(String(init.body)) }); return Response.json({ success: true }); }
    if (path === "/subscriptions" && subscriptions) return Response.json({ result: [{ rate_plan: { id: "workers_paid" }, current_period_start: "2026-12-04T00:00:00Z" }] });
    if (/^\/workers\/scripts\/(my-host|other)\/settings$/.test(path)) return Response.json({ result: { bindings: [{ name: "EFFECT_CI_HOST_NAME", type: "plain_text", text: "my-host" }] } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  assert.deepEqual(await hostBudget("my-host"), { host: "my-host", ...status, changed: false, change: "ci setup --name my-host --budget 25" });
  const said: string[] = [];
  t.mock.method(console, "error", (line: string) => { said.push(`${writes.length} ${line}`); });
  const planned = await hostBudget("my-host", 75, { plan: true });
  assert.equal(writes.length, 0, "--plan writes nothing");
  const set = await hostBudget("my-host", 75);
  assert.deepEqual(set, planned);
  assert.deepEqual([set.budget, set.was, set.used, set.changed, new Date(set.resets!).getUTCDate(), set.calendar, set.change], [75, "none", 3, true, 4, undefined, "ci setup --name my-host --budget 100"]);
  assert.deepEqual(writes.map(({ path, body: { name, type } }) => [path, name, type]), [["/workers/scripts/my-host/secrets", "EFFECT_CI_BUDGET", "secret_text"]]);
  assert.deepEqual(parseBudget(writes[0]!.body.text), { dollars: 75, day: 4 }, "as the host reads it");

  const restart = "Setting the budget restarts my-host: checks running now carry on, or start over.";
  assert.deepEqual(said, [`0 ${restart}`], "said once, before the write, and not by --plan");

  status = { ...status, budget: 75 };
  assert.equal((await hostBudget("my-host", 75)).changed, false);
  assert.equal(writes.length, 1, "the same budget again writes nothing");
  subscriptions = false;
  const off = await hostBudget("my-host", "off");
  assert.deepEqual([off.was, off.calendar, new Date(off.resets!).getUTCDate()], [75, true, 1]);
  assert.deepEqual(parseBudget(writes[1]!.body.text), { dollars: "off" }, "no made-up day when the login can't read the plan");

  assert.deepEqual(said, [`0 ${restart}`, `1 ${restart}`]);

  await assert.rejects(hostBudget("other", 80), /There is no Effect CI host other/, "another Worker is never written to");
  await assert.rejects(hostBudget("missing", 80), /There is no Effect CI host missing/);
  status = undefined;
  await assert.rejects(hostBudget("my-host", 75), /older than budgets\. Nothing was changed\.[^]*setup --name my-host/);
  assert.equal(writes.length, 2);
});
