// Setup and teardown touch only what the deployment state holds. What else has a name the host uses is someone's own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

interface Said { done?: any; error?: string; said: string[]; changes: string[]; has: string[]; contexts: string[] }
/** A fake account and a computer, for a series of commands. `forget`: another computer, without the record. */
const account = (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-account-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (op: string, options: object = {}): Said => {
    const { PATH } = process.env;
    const done = spawnSync(process.execPath, [fileURLToPath(new URL("./host-account.fixture.ts", import.meta.url)), directory, JSON.stringify({ op, ...options })], { env: { PATH }, encoding: "utf8", timeout: 180_000 });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout.trim().split("\n").at(-1)!) as Said;
  };
  return { run, forget: () => rmSync(join(directory, "config"), { recursive: true, force: true }) };
};
const things = { worker: "Worker shop", bucket: "R2 bucket shop-cache", token: "Access service token shop-agents", app: "Access application shop",
  bypass: "Access application for shop's /git", workflow: "Workflow shop", push: "Workflow shop-push", images: "Container images shop-ci-images" };

for (const [theirs, what] of Object.entries(things)) test(`setup stops at someone's own ${what} and changes nothing; teardown leaves it`, t => {
  const { run } = account(t), before = run("teardown", { theirs: [theirs] });
  for (const [op, last] of [["teardown", before], ["plan"], ["setup"], ["teardown"]] as [string, Said?][]) {
    const { error = "", changes, has } = last ?? run(op);
    assert.ok(error.includes(op === "teardown" ? "Nothing was deleted." : "Nothing was changed."), `${op}: ${error}`);
    assert.ok(error.toLowerCase().includes(`  ${what.toLowerCase()}`), `${op}: ${error}`);
    assert.doesNotMatch(error, /--adopt/);
    assert.deepEqual([changes, has], [[], before.has], op);
  }
});

test("a host the state holds is set up again and torn down whole, with its images and snapshots, beside someone's own things", t => {
  const { run } = account(t);
  assert.equal(run("setup").error, undefined);
  assert.equal(run("setup", { theirs: ["runs"] }).error, undefined);
  const { error, has, done } = run("teardown", { theirs: ["other"] });
  assert.deepEqual([error, has], [undefined, ["bucket shop", "image effectci-workspace-shop-abcdefgh2345:old", "snapshot", "worker shop-front"]]);
  assert.deepEqual(done.left, ["Container image effectci-workspace-shop-abcdefgh2345:old"]);
  // And its name is free again.
  assert.equal(run("setup").error, undefined);
});

test("an update builds an image only when what its build gets changed, and removes those neither it nor the version before it asks for", t => {
  const { run } = account(t), env = { EFFECT_CI_HOST_REPOSITORY: "app" };
  const asks = (...names: string[]) => names.map(name => `CI.image(new URL("./${name}/Dockerfile", import.meta.url));`).join("\n");
  const files = { ".agents/ci.ts": asks("tools", "db"), ".agents/tools/Dockerfile": "FROM node:24\nCOPY lock /x\n", ".agents/tools/lock": "1", ".agents/tools/helper.ts": "1", ".agents/db/Dockerfile": "FROM db\n",
    "examples/one/.agents/ci.ts": asks("tools"), "examples/one/.agents/tools/Dockerfile": "FROM example\n" };
  const images = ({ has, error }: Said) => { assert.equal(error, undefined); return has.filter(thing => thing.startsWith("image ")); };
  const first = run("setup", { env, files, theirs: ["other"] }), theirs = "image effectci-workspace-shop-abcdefgh2345:old", built = images(first).filter(image => image !== theirs);
  assert.equal(built.length, 2);
  assert.deepEqual(first.contexts.sort(), ["./Dockerfile", "./Dockerfile ./lock"]);

  const edited = { ...files, ".agents/ci.ts": `${asks("tools", "db")}\n// edited`, ".agents/tools/helper.ts": "2" }, second = run("setup", { env, files: edited });
  assert.deepEqual([images(second), second.contexts.length], [images(first), 2], "nothing built");

  // One goes, and one changes.
  const smaller = { ...edited, ".agents/ci.ts": asks("tools"), ".agents/tools/lock": "2" };
  const next = run("setup", { env, files: smaller });
  assert.equal(next.changes.filter(change => /^DELETE/.test(change)).length, 0, "the host can be rolled back");
  assert.ok(next.said.some(line => /kept to roll back to the version before this one: image-\w+, image-\w+\. The next update removes them\.$/.test(line)), next.said.join("\n"));
  assert.equal(images(next).length, 4);
  for (const progress of [{ running: 1 }, { running: "unreadable" }, { waiting: "image-0123456789ab: available" }, { running: 2, env: { ...env, EFFECT_CI_HOST_NAME: "shop" } }]) {
    const busy = run("setup", { env, files: smaller, ...progress });
    assert.equal(busy.changes.filter(change => /^DELETE/.test(change)).length, 0);
    assert.ok(busy.said.some(line => /a run in progress may use them: image-\w+, image-\w+\. A later update removes them\.$/.test(line)), busy.said.join("\n"));
    assert.equal(images(busy).length, 4);
  }
  // Neither the run this deploy is a step of, nor one that waits for approval in the host's own image.
  const plan = run("plan", { env: { ...env, EFFECT_CI_HOST_NAME: "shop" }, running: 1, waiting: "approval:deploy" });
  assert.deepEqual(plan.done.plan.filter(({ action }: { action: string }) => action === "delete").map(({ resource }: { resource: string }) => `image effectci-${resource}`).sort(), built.map(image => image.split("-shop-")[0]).sort());
  assert.deepEqual(plan.changes, []);
  const last = run("setup", { env });
  assert.deepEqual(last.changes.filter(change => /^DELETE/.test(change)).sort(), built.map(image => `DELETE ${image}`));
  assert.deepEqual([images(last).length, images(last).includes(theirs), last.contexts.length], [2, true, 3], "the new one, and one in no state");
  assert.deepEqual(run("teardown").has.filter(thing => thing.startsWith("image ")), [theirs]);
});

test("an image built by a setup that stopped before the host had it goes with the next one, when nothing asks for it any more", t => {
  const { run } = account(t), env = { EFFECT_CI_HOST_REPOSITORY: "app" };
  const files = { ".agents/ci.ts": 'CI.image(new URL("./db/Dockerfile", import.meta.url));', ".agents/db/Dockerfile": "FROM db\n" };
  assert.equal((run("setup", { env, files, stopAfter: "POST /r2/buckets" }) as { stopped?: boolean }).stopped, true);
  const { error, changes, has } = run("setup", { env, files: { ".agents/ci.ts": "" } });
  assert.equal(error, undefined);
  assert.equal(changes.filter(change => /^DELETE image effectci-image-/.test(change)).length, 1, changes.join("\n"));
  assert.deepEqual(has.filter(thing => thing.startsWith("image ")), []);
});

for (const stopAfter of ["PUT /workflows/shop", "POST /r2/buckets"]) test(`a setup stopped right after ${stopAfter} is finished by the next one`, t => {
  const { run } = account(t);
  assert.equal((run("setup", { stopAfter }) as { stopped?: boolean }).stopped, true);
  assert.equal(run("setup").error, undefined);
  assert.deepEqual(run("teardown").has, []);
});

for (const [stopAfter, what, left] of [["POST /access/apps", "Access application shop", ["app shop"]], ["POST /access/service_tokens", "Access service token shop-agents", []]] as const) test(`a setup stopped before the state had the id of its ${what}: the next one names it; teardown ${left.length ? "names it too" : "deletes it"}`, t => {
  const { run } = account(t);
  assert.equal((run("setup", { stopAfter }) as { stopped?: boolean }).stopped, true);
  const { error = "", changes } = run("setup");
  assert.ok(error.includes("Nothing was changed.") && error.includes(what), error);
  assert.deepEqual(changes, []);
  const { done, has } = run("teardown");
  assert.deepEqual([done.left, has], [left.length ? [what] : [], left]);
});

test("without its state, a live host is neither taken over nor torn down", t => {
  const { run, forget } = account(t);
  const { has } = run("setup");
  forget();
  for (const op of ["setup", "teardown"]) {
    const stopped = run(op);
    assert.match(stopped.error!, /\n {2}Worker shop\n {2}R2 bucket shop-cache\n {2}Access service token shop-agents\n {2}Access application shop\n {2}Access application for shop's \/git\n {2}Workflow shop\n {2}Workflow shop-push\n/);
    assert.deepEqual([stopped.changes, stopped.has], [[], has]);
  }
});
