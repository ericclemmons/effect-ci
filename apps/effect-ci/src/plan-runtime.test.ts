// The plan sandbox's runtime (plan-runtime.ts) plans a CI.on workflow for the run's own event:
// a merge-queue run plans its MergeQueue handler, never the Push handler's deploy.
import assert from "node:assert/strict";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import { planProgram } from "./plan-runtime.ts";

const checks = CI.step("checks", function* () {});
const deploy = CI.step("deploy", function* () {});
const module = { checks, deploy, default: CI.on({ Push: () => CI.all([checks, deploy]), MergeQueue: () => checks }) };
const ids = (planned: Awaited<ReturnType<typeof planProgram>>) => planned.plan.plan.nodes.map(node => node.id).sort();

test("a CI.on workflow is planned for the run's event: its handler's steps, no other's", async () => {
  assert.deepEqual(ids(await planProgram(module, [], "/w", { name: "push", ref: "refs/heads/main" })), ["checks", "deploy"]);
  assert.deepEqual(ids(await planProgram(module, [], "/w", { name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/x" })), ["checks"]);
  assert.deepEqual((await planProgram(module, [], "/w")).on, { default: ["Push", "MergeQueue"] });
});
