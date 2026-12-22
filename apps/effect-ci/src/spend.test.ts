import assert from "node:assert/strict";
import test from "node:test";
import { billingMonth } from "./billing-month.ts";
import { addUsage, budgetNotice, budgetStatus, currentSpend, usageCost, type Spend } from "./spend.ts";

const at = (text: string) => Date.parse(`${text}Z`);
const month = (now: string, day: number) => Object.values(billingMonth(at(now), day)).map(time => new Date(time).toISOString().slice(0, 10));
const usage = (id: string, seconds: number, done = false) => ({ id, seconds, cpuSeconds: seconds, instance: "standard-4" as const, done });
const cost = (seconds: number) => usageCost(usage("", seconds));
const used = (spend: Spend, now: string, day = 4) => budgetStatus(spend, { dollars: 50, day }, at(now)).used;
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is ${expected}`);

test("a billing month starts on the account's day, or the last day of a shorter month", () => {
  assert.deepEqual(month("2026-12-21T00:00", 4), ["2026-12-04", "2027-01-04"]);
  assert.deepEqual(month("2027-01-03T23:59", 4), ["2026-12-04", "2027-01-04"]);
  assert.deepEqual(month("2027-01-04T00:00", 4), ["2027-01-04", "2027-02-04"]);
  assert.deepEqual(month("2027-02-28T00:00", 31), ["2027-02-28", "2027-03-31"]);
  assert.deepEqual(month("2027-02-27T00:00", 31), ["2027-01-31", "2027-02-28"]);
  assert.deepEqual(month("2027-03-30T00:00", 31), ["2027-02-28", "2027-03-31"]);
});

test("a Container costs its memory and disk for as long as it runs, and the CPU it used", () => {
  const seconds = 1000, still = 12 * seconds * 0.0000025 + 20 * seconds * 0.00000007;
  close(usageCost({ seconds, cpuSeconds: 0, instance: "standard-4" }), still);
  close(usageCost({ seconds, cpuSeconds: 1500, instance: "standard-4" }), still + 1500 * 0.00002);
  close(usageCost({ seconds, instance: "standard-4" }), still + 2200 * 0.00002);
  // Never more CPU than it has, whatever it says.
  close(usageCost({ seconds, cpuSeconds: 1e9, instance: "standard-4" }), still + 4000 * 0.00002);
});

test("reports are running totals: repeated or missing ones don't change what a Container costs", () => {
  const spend = currentSpend(undefined, at("2026-12-10T00:00"), 4);
  addUsage(spend, usage("a", 0), at("2026-12-10T00:00"));
  close(used(spend, "2026-12-10T00:00"), usageCost({ ...usage("", 60), cpuSeconds: 0 }));
  for (const seconds of [60, 120, 120]) addUsage(spend, usage("a", seconds), at("2026-12-10T00:02"));
  close(used(spend, "2026-12-10T00:02"), cost(120));
  addUsage(spend, usage("a", 200, true), at("2026-12-10T00:04"));
  close(used(spend, "2026-12-10T00:04"), cost(200));
  // One that vanished keeps its last report, and is forgotten later.
  addUsage(spend, usage("b", 300), at("2026-12-10T01:00"));
  addUsage(spend, usage("c", 100, true), at("2026-12-10T05:00"));
  close(used(spend, "2026-12-10T05:00"), cost(200) + cost(300) + cost(100));
  assert.deepEqual(spend.open, {});
});

test("a new billing month starts at nothing; learning the billing day keeps what was counted", () => {
  const first = currentSpend(undefined, at("2026-12-10T00:00"), 1);
  addUsage(first, usage("a", 1000, true), at("2026-12-10T00:00"));
  // The first `--budget` names the account's day.
  const learned = currentSpend(first, at("2026-12-21T00:00"), 4);
  close(used(learned, "2026-12-21T00:00"), cost(1000));
  assert.equal(learned.since, at("2026-12-10T00:00"));
  close(used(learned, "2027-01-03T23:59"), cost(1000));
  assert.equal(used(learned, "2027-01-04T00:00"), 0);
});

test("a push hears nothing below 80%, then a warning, then why nothing starts; no budget or off never refuses", () => {
  const notice = (used: number, budget?: number | "off") => budgetNotice({ ...(budget === undefined ? {} : { budget }), used, since: 0, resets: at("2027-01-04T00:00") });
  assert.deepEqual(notice(39.99, 50), { lines: [] });
  assert.deepEqual(notice(40, 50).lines[1], "Change: ci setup --name effect-ci --budget 100    (or: --budget off)");
  assert.equal(notice(49.99, 50).refused, undefined);
  assert.equal(notice(50, 50).refused, "this month's $50 budget is used");
  assert.deepEqual(notice(1e6), { lines: [] });
  assert.deepEqual(notice(1e6, "off"), { lines: [] });
});
