import assert from "node:assert/strict";
import test from "node:test";
import { acquireSlot, emptyBudget, expireSlots, releaseSlot, slotAhead } from "./container-budget.ts";

// COST-GUARD: a host runs at most `cap` check Containers at once, across all its runs. A check past
// the cap waits for a slot (the host sends its run an event); it never polls and never fails for it.
test("a host grants check Containers up to its cap, then queues them in order", () => {
  const state = emptyBudget();
  assert.equal(acquireSlot(state, 2, "run-a:test", "run-a", 0), true);
  assert.equal(acquireSlot(state, 2, "run-a:lint", "run-a", 0), true);
  assert.equal(acquireSlot(state, 2, "run-b:test", "run-b", 0), false);
  assert.equal(acquireSlot(state, 2, "run-c:test", "run-c", 0), false);
  // Asking again (a replayed step) changes nothing.
  assert.equal(acquireSlot(state, 2, "run-a:test", "run-a", 0), true);
  assert.equal(acquireSlot(state, 2, "run-b:test", "run-b", 0), false);
  assert.deepEqual(Object.keys(state.leases).sort(), ["run-a:lint", "run-a:test"]);
  assert.deepEqual(state.waiting.map(waiter => waiter.key), ["run-b:test", "run-c:test"]);
  // A check that ends frees its slot for the first waiter, which its run is told about.
  assert.deepEqual(releaseSlot(state, 2, "run-a:test", 5), [{ key: "run-b:test", instance: "run-b" }]);
  assert.deepEqual(Object.keys(state.leases).sort(), ["run-a:lint", "run-b:test"]);
  // A waiter whose run ends (cancelled, superseded) leaves the queue and frees nothing.
  assert.deepEqual(releaseSlot(state, 2, "run-c:test", 6), []);
  assert.deepEqual(state.waiting, []);
  assert.deepEqual(releaseSlot(state, 2, "never-held", 7), []);
});

test("a slot whose run died without releasing it is reclaimed after its lease, never held forever", () => {
  const state = emptyBudget();
  acquireSlot(state, 1, "dead:test", "dead", 0);
  acquireSlot(state, 1, "live:test", "live", 10);
  assert.deepEqual(expireSlots(state, 1, 60_000, 30_000), []);
  assert.deepEqual(expireSlots(state, 1, 60_000, 60_001), [{ key: "live:test", instance: "live" }]);
  assert.deepEqual(Object.keys(state.leases), ["live:test"]);
});

test("a push takes only a free slot for its run, for a minute; once the run asks, it is the run's", () => {
  const state = emptyBudget();
  assert.equal(slotAhead(state, 2, "a:test", "a", 0, 60_000), true);
  assert.equal(slotAhead(state, 2, "b:test", "b", 0, 60_000), true);
  assert.equal(slotAhead(state, 2, "c:test", "c", 0, 60_000), false, "none is free");
  assert.equal(acquireSlot(state, 2, "a:test", "a", 5_000), true);
  assert.equal(acquireSlot(state, 2, "d:test", "d", 5_000), false);
  // b's run never asked: a check that waits gets its slot. a's is kept as any other.
  assert.deepEqual(expireSlots(state, 2, 3_600_000, 60_001), [{ key: "d:test", instance: "d" }]);
  assert.deepEqual(Object.keys(state.leases).sort(), ["a:test", "d:test"]);
  acquireSlot(state, 2, "e:test", "e", 60_002);
  releaseSlot(state, 3, "never-held", 60_003);
  acquireSlot(state, 3, "f:test", "f", 60_004);
  assert.equal(slotAhead(state, 4, "g:test", "g", 60_005, 60_000), false, "another check waits for one");
});

test("a lower cap after a redeploy grants nothing until enough slots free", () => {
  const state = emptyBudget();
  for (const key of ["a", "b", "c"]) acquireSlot(state, 3, key, key, 0);
  acquireSlot(state, 3, "d", "d", 0);
  assert.deepEqual(releaseSlot(state, 2, "a", 1), []);
  assert.deepEqual(releaseSlot(state, 2, "b", 2), [{ key: "d", instance: "d" }]);
});
