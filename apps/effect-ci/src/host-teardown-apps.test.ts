// Teardown and the live sites a host's runs deployed: only the ones it can prove are its, only when asked.
import assert from "node:assert/strict";
import test from "node:test";
import { account } from "./host-account-commands.fixture.ts";

const sites = [
  // Two projects' sites on one host, each made by the host, its last deploy the host's.
  { name: "walkthrough", marked: true, durableObjects: 1 }, { name: "docs", marked: true },
  // The same name as a site, but made by someone else before (or after) the host: no mark.
  { name: "admin" },
  // The host made it, and someone deployed it by hand afterwards.
  { name: "blog", marked: true, byHand: true },
];
const workers = (has: ReadonlyArray<string>) => has.filter(thing => thing.startsWith("worker ") && thing !== "worker shop").sort();

test("teardown lists the host's live sites apart, and --yes alone deletes nothing while there are any", t => {
  const { run } = account(t);
  run("setup", { sites });
  const listed = run("list").done;
  assert.deepEqual(listed.apps.map(({ name, proven, why, durableObjects }: any) => [name, proven, why ?? "", durableObjects]).sort(), [
    ["blog", false, "deployed by someone else after the host's last deploy", 0], ["docs", true, "", 0], ["walkthrough", true, "", 1]]);
  const refused = run("teardown");
  assert.match(refused.error ?? "", /^Nothing was deleted\. Host shop deployed these live sites:\n {2}walkthrough \(its 1 Durable Object class and all their data go with it\)\n {2}docs\n/);
  assert.match(refused.error ?? "", /--yes --apps .*\n.*--yes --keep-apps/);
  assert.deepEqual(refused.changes, []);
});

test("--keep-apps removes the host and keeps every site live", t => {
  const { run } = account(t);
  run("setup", { sites });
  const kept = run("teardown", { apps: "keep" });
  assert.equal(kept.done.removed, true, JSON.stringify(kept.done));
  assert.deepEqual(kept.done.appsDeleted, []);
  assert.deepEqual(workers(kept.has), ["worker admin", "worker blog", "worker docs", "worker walkthrough"]);
});

test("--apps deletes only the sites it proved, before the host, and names the rest", t => {
  const { run } = account(t);
  run("setup", { sites });
  const gone = run("teardown", { apps: "delete" });
  assert.equal(gone.done.removed, true, JSON.stringify(gone.done));
  assert.deepEqual([...gone.done.appsDeleted].sort(), ["docs", "walkthrough"]);
  assert.deepEqual(workers(gone.has), ["worker admin", "worker blog"]);
  const deletes = gone.changes.filter(change => change.startsWith("DELETE /workers/scripts/"));
  assert.deepEqual(deletes.slice(0, 2).sort(), ["DELETE /workers/scripts/docs", "DELETE /workers/scripts/walkthrough"]);
});

test("a delete takes only the sites the person saw, with no force: one Cloudflare refuses stays live, with why", t => {
  const { run } = account(t);
  // `docs` was deployed after the question, so it wasn't shown; another Worker still binds to `walkthrough`.
  run("setup", { sites });
  const gone = run("teardown", { apps: "delete", shown: ["walkthrough"], fail: "DELETE /workers/scripts/walkthrough" });
  assert.equal(gone.done.removed, true, JSON.stringify(gone.done));
  assert.deepEqual(gone.done.appsDeleted, []);
  assert.deepEqual(gone.done.appsLeft, [{ name: "walkthrough", why: "Cloudflare refused: another Worker still binds to it" }, { name: "docs", why: "not shown when you were asked" }]);
  assert.deepEqual(workers(gone.has), ["worker admin", "worker blog", "worker docs", "worker walkthrough"]);
  assert.ok(!gone.changes.some(change => change.includes("force")));
});
