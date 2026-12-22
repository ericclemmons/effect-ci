// A setup or a teardown that failed or was stopped half way.
import assert from "node:assert/strict";
import test from "node:test";
import { account, stops, things } from "./host-account-commands.fixture.ts";

const names = (left: ReadonlyArray<{ what: string }>) => left.map(({ what }) => what.replace(/ \(.*/, ""));

test("a first setup that failed is finished by the next one, before its Worker is more than a placeholder too", t => {
  const { run } = account(t);
  for (const fail of ["POST /access/service_tokens", "POST /access/apps", "PUT /workflows/shop"]) assert.match(run("setup", { fail }).error!, /You need the Workers Paid plan/);
  assert.equal(run("setup").error, undefined);
  assert.equal(run("teardown").done.removed, true);
});

for (const stopAfter of ["PUT /workflows/shop"]) test(`a setup stopped right after ${stopAfter} is finished by the next one`, t => {
  const { run } = account(t);
  assert.equal((run("setup", { stopAfter }) as { stopped?: boolean }).stopped, true);
  assert.equal(run("setup").error, undefined);
  assert.deepEqual(run("teardown").has, []);
});

// Cloudflare made it, and the setup was stopped before the state had its id: nothing shows whose it is.
for (const [stopAfter, what] of [["POST /access/apps", things.app], ["POST /access/service_tokens", things.token], ["PUT /workers/scripts/shop", things.worker], ["POST /r2/buckets", things.bucket]] as const)
  test(`a setup stopped before the state had its ${what}: setup and teardown name it and change nothing`, t => {
    const { run } = account(t);
    assert.equal((run("setup", { stopAfter }) as { stopped?: boolean }).stopped, true);
    for (const op of ["setup", "list", "teardown"]) stops(run(op), [what]);
  });

test("a setup stopped before the state had its Container application: teardown finds it through the Worker, and its snapshots", t => {
  const { run } = account(t);
  assert.equal((run("setup", { stopAfter: "POST /containers/applications" }) as { stopped?: boolean }).stopped, true);
  assert.match(run("list", { theirs: ["runs"] }).done.plan.map((step: { resource: string }) => step.resource).join("\n"), /^Container application effectci-workspacecontainer-containers-shop-/m);
  const { done, has } = run("teardown");
  assert.deepEqual([has, done.left, done.removed], [[], [], true]);
});

for (const [stopAfter, what, still] of [["POST /tokens", "API token effect-ci shop containers", /starts Containers/]] as const)
  test(`a setup stopped before the state had its ${what}: teardown doesn't say Removed, and says what is left, each time`, t => {
    const { run } = account(t);
    assert.equal((run("setup", { stopAfter }) as { stopped?: boolean }).stopped, true);
    for (const op of ["list", "teardown", "teardown"]) {
      const { done } = run(op);
      assert.deepEqual([names(done.left), done.removed], [[what], false], op);
      assert.match(done.left[0].still, still);
    }
    assert.equal(run("setup").error, undefined);
    assert.deepEqual(names(run("teardown").done.left), [what]);
  });

for (const [how, stop] of [["R2 refused to delete the bucket", { fail: "DELETE /r2/buckets/shop-cache" }], ["it was stopped after the Worker went", { stopAfter: "DELETE /workers/scripts/shop" }]] as const)
  test(`a teardown that didn't finish (${how}) is finished by the next one, snapshots and images too`, t => {
    const { run } = account(t);
    run("setup");
    run("setup", { theirs: ["runs"] });
    const { done } = run("teardown", stop);
    if (done) {
      assert.deepEqual([done.removed, done.again], [false, true]);
      assert.ok(names(done.left).includes(things.bucket) && done.stopped.includes("not empty"), JSON.stringify(done));
    }
    // Setup doesn't build on half a host.
    const { error = "", changes } = run("setup");
    assert.match(error, /Nothing was changed\. Finish it first:\n {2}ci teardown --name shop --yes$/);
    assert.deepEqual(changes, []);
    const next = run("teardown");
    assert.deepEqual([next.has, next.done.left, next.done.removed], [[], [], true]);
    assert.deepEqual(run("teardown").done.plan, []);
    assert.equal(run("setup").error, undefined);
  });
