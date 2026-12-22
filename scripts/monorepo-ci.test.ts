import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as CI from "@effect-ci/ci";
import { platformApps } from "../.agents/ci.ts";
import workflow from "../.agents/ci/app-cd.ts";

async function capture(definition: CI.Workflow<unknown>, failure?: string,
  event: CI.Event = { _tag: "PullRequest", raw: { provider: "github" }, ref: "refs/heads/main" }) {
  const commands: { cwd: string; command: string }[] = [];
  const run = CI.runPromise(definition, {
    output: "silent",
    event,
    source: { checkout: Effect.sync(() => CI.Workspace.local("/repo")) },
    executor: { execute: input => {
      commands.push({ cwd: input.workspace.cwd, command: input.command });
      return Effect.succeed({ exitCode: input.command === failure ? 1 : 0, stdout: "", stderr: "" });
    } },
  });
  return { commands, run };
}

test("ordinary root CI tests/builds the tutorial without deployment or approval", async () => {
  const { commands, run } = await capture(workflow);
  await run;
  assert.ok(commands.some(c => c.cwd === "/repo/examples/walkthrough" && c.command === "pnpm test"));
  assert.ok(commands.some(c => c.cwd === "/repo/examples/walkthrough" && c.command === "pnpm build"));
  assert.ok(commands.some(c => c.command === "pnpm check"));
  assert.ok(commands.every(c => !/deploy|publish|approval/.test(c.command)));
});

test("normal main push performs CD for platform apps, never tutorial, repair or verification fixtures", async () => {
  const { commands, run } = await capture(workflow, undefined, { _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/main" });
  await run;
  const deployments = commands.filter(c => c.command.includes("cf deploy"));
  assert.deepEqual(deployments.map(c => c.cwd), platformApps.map(app => `/repo/apps/${app}`));
  assert.ok(deployments.every(c => c.command === "./node_modules/.bin/cf deploy --prebuilt"));
  for (const deployment of deployments) {
    const index = commands.indexOf(deployment);
    assert.deepEqual(commands[index - 1], { cwd: deployment.cwd,
      command: "./node_modules/.bin/cf workers triggers deploy --prebuilt" });
  }
  assert.ok(!platformApps.some(app => /^(demo|hmd-demo|repair-.*)$/.test(app)));
  assert.ok(commands.every(c => !/scripts\/deploy|access-only|secret/.test(c.command)));
});

test("platform deployments get the full Workflows step budget for slow image preparation", async () => {
  const budgets = new Map<string, unknown>();
  await CI.runPromise(workflow, {
    output: "silent",
    event: { _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/main" },
    source: { checkout: Effect.sync(() => CI.Workspace.local("/repo")) },
    executor: { execute: input => {
      if (input.command === "./node_modules/.bin/cf deploy --prebuilt") budgets.set(input.stepId, input.options?.timeout);
      return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
    } },
  });
  // A single Cloudflare image preparation took 11 minutes and timed out a
  // 15-minute deploy. 30 minutes is the native Workflows step maximum.
  assert.deepEqual(Object.fromEntries(budgets),
    Object.fromEntries(platformApps.map(app => [`deploy ${app}`, "30 minutes"])));
});

test("failed trigger registration prevents rollout and every later app", async () => {
  const { commands, run } = await capture(workflow,
    "./node_modules/.bin/cf workers triggers deploy --prebuilt", { _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/main" });
  await assert.rejects(run, /Command failed/);
  assert.ok(commands.some(c => c.command.includes("triggers deploy")));
  assert.ok(commands.every(c => !c.command.includes("cf deploy")));
  assert.ok(commands.every(c => c.cwd !== "/repo/apps/effect-ci"));
});

test("failed validation prevents every platform deployment", async () => {
  const { commands, run } = await capture(workflow, "pnpm check", { _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/main" });
  await assert.rejects(run, /Command failed/);
  assert.ok(commands.every(c => !c.command.includes("cf deploy")));
});

test("a failed app build stops CD before that deployment and every later target", async () => {
  const { commands, run } = await capture(workflow,
    "pnpm build", { _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/main" });
  await assert.rejects(run, error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2, "both independent build validations retain their failures");
    for (const failure of error.errors) {
      assert.ok(failure instanceof CI.CommandError);
      assert.equal(failure.command, "pnpm build");
      assert.equal(failure.exitCode, 1);
    }
    return true;
  });
  assert.ok(commands.every(c => !c.command.includes("cf deploy")));
  assert.ok(!commands.some(c => c.cwd === "/repo/apps/effect-ci"));
});

test("feature pushes and manual runs validate without automatic production deployment", async () => {
  for (const event of [
    { _tag: "Push", raw: { provider: "github" }, ref: "refs/heads/feature/demo" },
    { _tag: "Dispatch", raw: { provider: "github" }, ref: "refs/heads/main" },
    { _tag: "Push", raw: { provider: "github" } },
  ] satisfies CI.Event[]) {
    const { commands, run } = await capture(workflow, undefined, event);
    await run;
    assert.ok(commands.every(c => !c.command.includes("cf deploy")));
  }
});

test("every product app has main-branch CD and test apps stay separate", () => {
  const docs = JSON.parse(readFileSync("apps/docs/builds.json", "utf8"));
  assert.equal(docs.provider, "Workers Builds");
  assert.equal(docs.branch, "main");
  assert.equal(docs.worker, "effect-ci-docs");
  assert.equal(docs.buildCommand, "pnpm docs:build");
  assert.equal(docs.deployCommand, "pnpm --filter @effect-ci/docs exec cf deploy --prebuilt");
  assert.deepEqual([...platformApps, "docs"].sort(), readdirSync("apps").sort());
  assert.ok(readdirSync("test/apps").includes("repair-events"));
  assert.ok(readdirSync("examples/walkthrough").includes("tutorial"));
});

test("native Cloudflare runs the same root graph, without a custom deployment protocol", () => {
  const native = readFileSync("apps/effect-ci/src/monorepo-workflow.ts", "utf8");
  assert.match(native, /from "\.\.\/\.\.\/\.\.\/\.agents\/ci\.ts"/);
  assert.match(native, /return workflow;/);
  assert.doesNotMatch(native, /publishPlatform|nativeMonorepoProgram|finalize:|versions\//);
});

test("GitHub pushes the checks to the Effect CI host, without Cloudflare deployment credentials", () => {
  const yaml = readFileSync(".github/workflows/monorepo.yml", "utf8");
  assert.match(yaml, /effect-ci@latest push --format=text/);
  assert.doesNotMatch(yaml, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);
  assert.doesNotMatch(yaml, /cloudflare-deploy|deployPlatform/);
  const reusable = readFileSync(".github/workflows/effect-ci.yml", "utf8");
  assert.doesNotMatch(reusable, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID/);
  const recipes = readFileSync(".github/workflows/e2e.yml", "utf8");
  assert.doesNotMatch(recipes, /^\s+uses:\s+\.github\//m, "local reusable workflow references require ./");
});

test("the recipe checks leave 4 of GitHub's 20 runners free for an npm publish", () => {
  const { parse } = createRequire(new URL("../packages/ci/package.json", import.meta.url))("yaml") as { parse: (text: string) => unknown };
  type Job = { needs?: string[]; uses?: string; strategy?: { "max-parallel"?: number; matrix: Record<string, unknown[]> } };
  const { jobs } = parse(readFileSync(".github/workflows/e2e.yml", "utf8")) as { jobs: Record<string, Job> };
  // The most runners a job uses at once. A call to effect-ci.yml plans and executes side by side.
  const runners = ([, job]: [string, Job]) => {
    const { include = [], ...axes } = job.strategy?.matrix ?? {};
    const size = Object.values(axes).reduce((product, axis) => product * axis.length, 1) * (Object.keys(axes).length ? 1 : include.length || 1);
    return Math.min(size, job.strategy?.["max-parallel"] ?? size) * (job.uses ? 2 : 1);
  };
  const sum = (some: [string, Job][]) => some.reduce((total, job) => total + runners(job), 0);
  const all = Object.entries(jobs);
  const second = all.filter(([, job]) => job.needs);
  const first = new Set(second.flatMap(([, job]) => job.needs!));
  // Every job of the second stage waits for the whole first stage; the rest can run beside either.
  for (const [name, job] of second) assert.deepEqual(new Set(job.needs), first, name);
  const beside = all.filter(([name, job]) => !job.needs && !first.has(name));
  const most = sum(beside) + Math.max(sum(second), sum(all.filter(([name]) => first.has(name))));
  assert.ok(most <= 16, `${most} jobs can run at once; lower a max-parallel in .github/workflows/e2e.yml`);
});

test("every check in .agents/ci.ts runs on GitHub: on pull requests or after a release, each in exactly one job", async () => {
  const { parse } = createRequire(new URL("../packages/ci/package.json", import.meta.url))("yaml") as { parse: (text: string) => unknown };
  type Call = { if: string; with: { workflow: string; event: string; matrix?: string } };
  const { jobs } = parse(readFileSync(".github/workflows/transition-baseline.yml", "utf8")) as { jobs: Record<string, Call> };
  // The whole plan for an event, as the GitHub job sees it: the CLI names each step's export (its target).
  const planned = (event: string) => {
    const { output } = spawnSync(process.execPath, ["packages/cli/src/effect-ci.ts", "--workflow", ".agents/ci.ts", "plan"], {
      env: { ...process.env, EFFECT_CI_EVENT: event, EFFECT_CI_EVENT_FD: "3" }, stdio: ["ignore", "ignore", "inherit", "pipe"],
    });
    return String(output[3]).split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as CI.RuntimeEvent)
      .flatMap(event => event.type === "workflow.plan" ? event.plan.nodes.flatMap(node => node.target ?? []) : []).sort();
  };
  const groups = (call: Call) => (JSON.parse(call.with.matrix ?? '{"include":[{"mode":"execute"}]}') as { include: Array<{ mode: string; actions?: string }> })
    .include.filter(job => job.mode === "execute").map(job => JSON.parse(job.actions ?? "[]") as string[]);

  const pr = planned(jobs.ci!.with.event);
  assert.deepEqual(groups(jobs.ci!).flat().sort(), pr, "each pull request check is in exactly one job");
  // After a release one job runs the whole dispatch plan.
  assert.deepEqual(groups(jobs["after-release"]!), [[]]);
  const release = planned(jobs["after-release"]!.with.event);
  assert.deepEqual(release, ["oracles1", "oracles2", "oraclesTraced"]);

  const ci = await import("../.agents/ci.ts") as Record<string, unknown>;
  const steps = Object.entries(ci).filter(([, value]) => Effect.isEffect(value)).map(([name]) => name);
  const nowhere = steps.filter(name => !pr.includes(name) && !release.includes(name)
    && !["validate", "afterRelease", "deploy", "deployHost"].includes(name));
  assert.deepEqual(nowhere, [], "these checks run on no pull request and after no release");
});
