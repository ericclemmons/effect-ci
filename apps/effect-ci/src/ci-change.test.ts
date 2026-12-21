import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import { approverProblem, ciChangeRequest, ciDefinitionPaths, planDiff, type CiChange } from "./ci-change.ts";
import { standaloneProgram } from "./standalone-program.ts";

test("the CI definition: the project's .agents/, and package.json only when CI runs its scripts", () => {
  const changed = [".agents/ci.ts", ".agents/actions/lint.ts", "package.json", "src/index.ts", "apps/web/.agents/ci.ts", "apps/web/package.json"];
  assert.deepEqual(ciDefinitionPaths(changed, ".", false), [".agents/ci.ts", ".agents/actions/lint.ts"]);
  assert.deepEqual(ciDefinitionPaths(changed, ".", true), [".agents/ci.ts", ".agents/actions/lint.ts", "package.json"]);
  assert.deepEqual(ciDefinitionPaths(changed, "apps/web", true), ["apps/web/.agents/ci.ts", "apps/web/package.json"]);
  assert.deepEqual(ciDefinitionPaths(["src/index.ts", "README.md"], ".", true), []);
});

test("the approval shows the plan diff: removed check: lint", () => {
  const diff = planDiff(["checkout", "project workflow", "lint", "test"], ["test", "e2e"]);
  assert.deepEqual(diff, { removed: ["lint"], added: ["e2e"] });
  const request = ciChangeRequest({ base: "main", paths: [".agents/ci.ts"], ...diff, pushedBy: "agent@example.com" });
  assert.equal(request.title, "CI changed: land on main?");
  assert.equal(request.summary, [
    "changed: .agents/ci.ts",
    "removed check: lint",
    "added check: e2e",
    "Approve as someone other than agent@example.com.",
  ].join("\n"));
  assert.match(ciChangeRequest({ base: "main", paths: ["package.json"] }).summary, /checks: the base's plan is unknown/);
});

test("the pusher, or someone not signed in, can't approve; anyone else can", () => {
  const change: CiChange = { base: "main", paths: [".agents/ci.ts"], pushedBy: "Agent@Example.com" };
  assert.match(approverProblem(change, { actor: "agent@example.com" })!, /pushed this commit/);
  assert.match(approverProblem(change, {})!, /without a signed-in approver/);
  assert.equal(approverProblem(change, { actor: "eric@example.com" }), undefined);
});

/** The host program on a project whose checks pass, with a CI change and these approvers. */
const hostRun = async (change: CiChange | undefined, approvers: ReadonlyArray<string | undefined | "reject">) => {
  const project = mkdtempSync(join(tmpdir(), "ci-change-"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { lint: "true", test: "true" } }));
  const asked: string[] = [];
  try {
    const result = await CI.runPromise(standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined,
      { ciChange: async () => change }).workflow, {
      output: "silent",
      ci: true,
      source: { checkout: Effect.sync(() => CI.Workspace.local(project)) },
      workspaceFileSystem: {
        readFile: (workspace, path) => Effect.sync(() => { try { return readFileSync(join(workspace.cwd, path), "utf8"); } catch { return undefined; } }),
        exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
      },
      executor: { execute: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) },
      approval: {
        request: request => Effect.sync(() => {
          asked.push(`${request.title} | ${request.summary.split("\n")[0]}`);
          const approver = approvers[asked.length - 1];
          return approver === "reject" ? { decision: "rejected" as const, actor: "eric@example.com" }
            : { decision: "approved" as const, ...(approver ? { actor: approver } : {}) };
        }),
      },
    }).then(() => "passed", (error: unknown) => `failed: ${String((error as { message?: string }).message ?? error)}`);
    return { result, asked };
  } finally { rmSync(project, { recursive: true, force: true }); }
};

const change: CiChange = { base: "main", paths: [".agents/ci.ts"], removed: ["lint"], added: [], pushedBy: "agent@example.com" };

test("a queued commit that changed CI lands only when someone other than its pusher approves", async () => {
  const { result, asked } = await hostRun(change, ["agent@example.com", undefined, "eric@example.com"]);
  assert.equal(result, "passed");
  assert.deepEqual(asked, Array(3).fill("CI changed: land on main? | changed: .agents/ci.ts"),
    "the pusher's own yes and an anonymous yes don't count: it asks again");
});

test("a rejection, or only the pusher answering, refuses the commit", async () => {
  assert.match((await hostRun(change, ["reject"])).result, /^failed: .*rejected/);
  const self = await hostRun(change, Array(5).fill("agent@example.com"));
  assert.match(self.result, /^failed: CI change to main: no approval from someone other than the pusher/);
  assert.equal(self.asked.length, 5);
});

test("a commit that left CI alone asks nobody", async () => {
  assert.deepEqual(await hostRun(undefined, []), { result: "passed", asked: [] });
});
