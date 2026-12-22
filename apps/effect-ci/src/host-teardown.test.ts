// A teardown that failed or was stopped half way. In a file of its own: it goes through teardown's real waits.
import assert from "node:assert/strict";
import test from "node:test";
import { account, things } from "./host-account-commands.fixture.ts";

const names = (left: ReadonlyArray<{ what: string }>) => left.map(({ what }) => what.replace(/ \(.*/, ""));

for (const [how, stop] of [["R2 refused to delete the bucket", { fail: "DELETE /r2/buckets/shop-cache" }], ["it was stopped after the Worker went", { stopAfter: "DELETE /workers/scripts/shop" }]] as const)
  test(`a teardown that didn't finish (${how}) is finished by the next one, snapshots and images too`, t => {
    const { run } = account(t);
    run("setup");
    run("setup", { theirs: ["runs"] });
    const { done } = run("teardown", stop);
    if (done) {
      assert.deepEqual([done.removed, done.again], [false, true]);
      assert.equal(done.stopped, "R2 didn't delete the bucket shop-cache: an upload that never finished holds it, and R2 drops that within two days. Run teardown again then, for the bucket and what is left with it.");
      // The rest goes, except what Alchemy deletes only after the bucket.
      assert.deepEqual(names(done.left).sort(), [things.app, things.token, things.bucket].sort());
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
