// A name in the state is no proof: another computer's host, or someone's own thing, may have it by now.
import assert from "node:assert/strict";
import test from "node:test";
import { account, stops, things } from "./host-account-commands.fixture.ts";

const whole = [things.worker, things.bucket, things.token, things.app, things.bypass, things.workflow, things.push];

for (const [how, first] of [["complete", {}], ["one that failed half way", { fail: "POST /access/service_tokens" }], ["one that was refused everything", { fail: ".*" }]] as const)
  test(`after a setup (${how}) was emptied by hand and another computer set the name up, the first one's commands stop`, t => {
    const { run, empty } = account(t);
    run("setup", { computer: "A", ...first });
    empty();
    assert.equal(run("setup", { computer: "B" }).error, undefined);
    const { has } = run("setup", { computer: "B", theirs: ["runs"] });
    for (const op of ["list", "teardown", "setup"]) stops(run(op, { computer: "A" }), [...whole, things.images]);
    assert.deepEqual(run("list", { computer: "B" }).has, has);
    assert.equal(run("teardown", { computer: "B" }).done.removed, true);
  });

for (const [how, first] of [["deleted by hand", {}], ["never made", { fail: ".*" }]] as const) test(`someone's own things by the names of a host that was ${how} stop setup and teardown`, t => {
  const { run, empty } = account(t);
  run("setup", first);
  empty();
  stops(run("setup", { theirs: ["worker", "bucket", "workflow", "images"] }), [things.worker, things.bucket, things.workflow, things.images]);
  stops(run("teardown"), [things.worker, things.bucket, things.workflow, things.images]);
});

test("a bucket someone made by the name of the host's own, which was deleted by hand, stops setup and teardown, and stays", t => {
  const { run } = account(t);
  assert.equal(run("setup").error, undefined);
  stops(run("setup", { theirs: ["another bucket"] }), [things.bucket]);
  for (const op of ["list", "teardown"]) stops(run(op), [things.bucket]);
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
