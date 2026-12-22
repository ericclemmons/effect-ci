import assert from "node:assert/strict";
import test from "node:test";
import { hostRunId } from "./artifacts-push.ts";
import { armRepositorySchedule, nextTick, scheduleExport, startScheduledRun, type ScheduleAlarm } from "./repository-schedule.ts";

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/walkthrough.git";
const [first, second] = ["1".repeat(40), "2".repeat(40)];

const workflowFile = (schedule: string) => `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

${schedule}

export default CI.on({ Schedule: Effect.void })
`;

/** An Artifacts repository whose commits each hold one `.agents/ci.ts`. */
const repository = (files: Record<string, string | undefined>, head = first) => {
  const blob = (text: string) => ({ size: text.length, arrayBuffer: async () => new TextEncoder().encode(text).buffer });
  const ARTIFACTS = {
    get: async () => ({
      info: async () => ({ remote, defaultBranch: "main" }),
      log: async ({ ref }: { ref: string }) => ref === "main" ? [{ hash: head }] : [],
      readCommit: async (hash: string) => hash in files ? { hash, treeHash: `root-${hash}` } : null,
      readTree: async (hash: string) => {
        const [kind, commit] = hash.split("-") as [string, string];
        if (kind === "root") return [{ name: ".agents", type: "tree", hash: `agents-${commit}` }, { name: "package.json", type: "blob", hash: "x" }];
        return files[commit] === undefined ? [] : [{ name: "ci.ts", type: "blob", hash: `file-${commit}` }];
      },
      readBlob: async (hash: string) => blob(files[hash.slice(5)]!),
      [Symbol.dispose]() {},
    }),
  } as unknown as Artifacts;
  return { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
};

const alarms = () => {
  const set: Array<[string, string | undefined]> = [];
  return { set, alarm: (_repo: string): ScheduleAlarm => ({ set: async (repo, cron) => { set.push([repo, cron]); return cron ? 1 : undefined; } }) };
};

test("the host reads a literal schedule export as text and rejects anything else", () => {
  assert.equal(scheduleExport(workflowFile(`export const schedule = "0 3 * * *"`)), "0 3 * * *");
  assert.equal(scheduleExport(workflowFile(`export const schedule: string = '*/15 * * * *';`)), "*/15 * * * *");
  for (const line of [
    `export const schedule = "0 0 3 * * *"`, // six fields
    `export const schedule = "0 99 * * *"`,
    `export const schedule = nightly()`,
    `// export const schedule = "0 3 * * *"`,
    `const schedule = "0 3 * * *"`,
  ]) assert.equal(scheduleExport(workflowFile(line)), undefined, line);
  assert.equal(nextTick("0 3 * * *", Date.parse("2026-12-15T02:59:00Z")), Date.parse("2026-12-15T03:00:00Z"));
  assert.equal(nextTick("0 3 * * *", Date.parse("2026-12-15T03:00:00Z")), Date.parse("2026-12-16T03:00:00Z"));
});

test("a default-branch push arms the schedule, removing the export disarms it, other branches leave it", async () => {
  const environment = repository({ [first]: workflowFile(`export const schedule = "0 3 * * *"`), [second]: workflowFile("") });
  const { set, alarm } = alarms();
  assert.deepEqual(await armRepositorySchedule(environment, alarm, { repo: "walkthrough", ref: "refs/heads/main", after: first }),
    { cron: "0 3 * * *", next: 1 });
  assert.deepEqual(await armRepositorySchedule(environment, alarm, { repo: "walkthrough", ref: "refs/heads/topic", after: second }),
    { skipped: "not the default branch" });
  assert.deepEqual(await armRepositorySchedule(environment, alarm, { repo: "walkthrough", ref: "refs/heads/main", after: second }), {});
  assert.deepEqual(set, [["walkthrough", "0 3 * * *"], ["walkthrough", undefined]]);
});

test("a workflow the host can't read leaves the schedule as it was", async () => {
  const environment = repository({ [first]: workflowFile(`export const schedule = "0 3 * * *"`) });
  const { set, alarm } = alarms(), get = environment.ARTIFACTS.get;
  await Promise.all(["readTree", "readBlob", "readCommit"].map(async read => {
    const ARTIFACTS = { get: async (name: string) => ({ ...await get(name), [read]: async () => null }) } as unknown as Artifacts;
    const armed = await armRepositorySchedule({ ...environment, ARTIFACTS }, alarm, { repo: "walkthrough", ref: "refs/heads/main", after: first });
    assert.match("skipped" in armed ? armed.skipped : "", /the schedule stays as it was$/, read);
  }));
  assert.deepEqual(set, []);
});

const landedHead = async () => true;

test("F3: a tick runs only a head the host landed, never a raw push the gate hasn't taken back yet", async () => {
  const environment = repository({ [second]: workflowFile(`export const schedule = "0 3 * * *"`) }, second);
  const created: string[] = [];
  const workflow = { create: async ({ id }: { id: string }) => { created.push(id); }, get: async () => ({}) } as unknown as Workflow<never>;
  const state = { repo: "walkthrough", cron: "0 3 * * *" };
  const asked: string[][] = [];
  const result = await startScheduledRun(environment, workflow, state, 1, async (...key) => (asked.push(key), false));
  assert.ok("skipped" in result);
  assert.deepEqual(created, []);
  assert.deepEqual(asked, [["walkthrough", "main", second]]);
});

test("a tick runs the default branch's head as a Schedule, once per tick", async () => {
  const environment = repository({ [second]: workflowFile(`export const schedule = "0 3 * * *"`) }, second);
  const created = new Map<string, unknown>();
  const workflow = {
    create: async ({ id, params }: { id: string; params: unknown }) => {
      if (created.has(id)) throw Error("instance.already_exists");
      created.set(id, params);
    },
    get: async (id: string) => { if (!created.has(id)) throw Error("not found"); return {}; },
  } as unknown as Workflow<never>;
  const tick = Date.parse("2026-12-15T03:00:00Z");
  const state = { repo: "walkthrough", cron: "0 3 * * *" };
  const id = hostRunId("schedule", "walkthrough", String(tick));
  const refused = "this month's $50 budget is used";
  assert.deepEqual(await startScheduledRun(environment, workflow, state, tick, landedHead, { budgetNotice: async () => ({ refused, lines: [] }) }), { skipped: refused });
  assert.deepEqual(await startScheduledRun(environment, workflow, state, tick, landedHead), { instanceId: id });
  // A retried alarm for the same tick finds the run it already started.
  assert.deepEqual(await startScheduledRun(environment, workflow, state, tick, landedHead), { instanceId: id });
  assert.deepEqual([...created], [[id, {
    trigger: "remote", repository: remote, ref: "refs/heads/main", revision: second, schedule: { cron: "0 3 * * *", scheduledTime: tick },
  }]]);
});
