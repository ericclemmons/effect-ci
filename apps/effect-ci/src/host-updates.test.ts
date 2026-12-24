// A host set up again, updated and torn down: what the deployment state holds decides.
import assert from "node:assert/strict";
import test from "node:test";
import { account, type Said } from "./host-account-commands.fixture.ts";

test("a host the state holds is set up again and torn down whole, with its images and snapshots, beside someone's own things", t => {
  const { run } = account(t);
  assert.equal(run("setup").error, undefined);
  assert.equal(run("setup", { theirs: ["runs"] }).error, undefined);
  const old = [{ what: "Container image effectci-workspace-shop-abcdefgh2345:old", still: "storing it costs money above the plan's limit" }];
  assert.deepEqual(run("list", { theirs: ["other"] }).done.left, old);
  const { error, has, done } = run("teardown");
  assert.deepEqual([error, has], [undefined, ["bucket shop", "image effectci-workspace-shop-abcdefgh2345:old", "snapshot", "worker shop-front"]]);
  assert.deepEqual([done.left, done.deleted, done.removed, done.again], [old, true, false, false]);
  // And its name is free again.
  assert.equal(run("setup").error, undefined);
});

/** The task cache as setup recorded it before 0.1.255: its rule names no host, and nothing says it may be emptied. */
const beforeRulesNamedHosts = (row: any) => {
  delete row.props.forceDestroy;
  for (const part of [row.props, row.attr]) for (const rule of part.lifecycleRules) rule.id = "expire-1-day";
};

test("a host whose record is from an earlier setup is torn down whole: its full cache, and an image only an earlier version of its Worker names", t => {
  const { run, earlier } = account(t), unclear = "effectci-image-ba9876543210-shop-abcdefgh2345:one";
  assert.equal(run("setup").error, undefined);
  earlier("TaskCache", beforeRulesNamedHosts);
  const listed = run("list", { theirs: ["earlier rule", "cached", "lost image"] });
  assert.deepEqual(listed.changes, [], "a list changes nothing");
  assert.ok(JSON.stringify(listed.done).includes("effectci-image-0123456789ab-shop-abcdefgh2345"), JSON.stringify(listed.done));
  const { error, has, done } = run("teardown");
  assert.deepEqual([error, has, done.deleted], [undefined, [`image ${unclear}`], true]);
  assert.deepEqual(done.left.map(({ what }: { what: string }) => what), [`Container image ${unclear}`]);
});

test("a full bucket that isn't the host's keeps what's in it, whichever setup wrote the host's record", t => {
  for (const old of [false, true]) {
    const { run, earlier } = account(t);
    assert.equal(run("setup").error, undefined);
    if (old) earlier("TaskCache", beforeRulesNamedHosts);
    const { changes, has, error, done } = run("teardown", { theirs: ["another bucket", "cached"] });
    assert.deepEqual([changes.filter(change => change.includes("/r2/") && change.endsWith("/objects")), has.includes("bucket shop-cache")], [[], true]);
    if (!old) assert.match(error ?? "", /Nothing was deleted\./);
    else assert.ok(done.left.some(({ what }: { what: string }) => what === "R2 bucket shop-cache"), JSON.stringify(done));
  }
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
  assert.match(run("setup", { env, files, fail: "POST /r2/buckets" }).error!, /You need the Workers Paid plan/);
  const { error, changes, has } = run("setup", { env, files: { ".agents/ci.ts": "" } });
  assert.equal(error, undefined);
  assert.equal(changes.filter(change => /^DELETE image effectci-image-/.test(change)).length, 1, changes.join("\n"));
  assert.deepEqual(has.filter(thing => thing.startsWith("image ")), []);
});
