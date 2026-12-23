// Two workflows in one `CI.all`, as a host runs them: the real CLI plans ci.ts, the host's real run takes that plan.
// Only its Containers and storage are simulated. Neither workflow cancels the other; a newer push cancels only its own branch's work.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BranchState, runSuperseded, supersededExitCode, type BranchEvent } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { landedRunId } from "./artifacts-push.ts";
import { run } from "./standalone-run.test-support.ts";

const cli = fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url));
const steps = `import * as CI from "effect-ci"
const step = (id: string) => CI.step(id, function* () { yield* (yield* CI.workspace).exec("echo " + id) })
export const lint = step("lint"), test = step("test"), build = step("build")
`;
const sha = (text: string) => createHash("sha1").update(text).digest("hex");
const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};

/** A host of a project with this ci.ts, whose checks all read app.txt. */
const host = (t: TestContext, workflow: string) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-together-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".agents"));
  writeFileSync(join(root, "package.json"), '{"name":"together","private":true,"type":"module"}');
  writeFileSync(join(root, ".agents/ci.ts"), steps + workflow);
  const planOf = (event: string, ref: string) => {
    const { stdout, stderr } = spawnSync(process.execPath, [cli, "plan", "--format=json"], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: root, EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_HOST_WORKSPACE: "1",
      EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_FAILED_CHECKS: "[]", EFFECT_CI_EVENT: event, GITHUB_REF: ref } as unknown as NodeJS.ProcessEnv });
    assert.match(stdout, /"ok": ?true/, stdout + stderr);
    return JSON.stringify({ plan: JSON.parse(stdout) });
  };
  const commits = new Map<string, string>(), trees = new Map<string, ReadonlyArray<object>>(), landed: string[] = [], branches = new Map<string, BranchState>();
  const artifacts = { get: async () => ({ info: async () => ({ defaultBranch: "main" }), log: async () => [], readCommit: async (id: string) => commits.has(id) ? { treeHash: commits.get(id) } : null,
    readTree: async (hash: string) => trees.get(hash) ?? null, readBlob: async () => null, createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) };
  const branch = (id: string) => branches.get(id) ?? branches.set(id, (() => {
    const listeners = new Set<(event: BranchEvent) => void>(), state = new BranchState(storage()), push = state.push.bind(state);
    return Object.assign(state, { nudge: async () => {}, listeners, push: async (...pushed: Parameters<typeof push>) => { const result = await push(...pushed); for (const tell of listeners) tell({ head: pushed[0] }); return result; } });
  })()).get(id)!;
  let runs = 0;
  /** `hold`: what each check waits for before it ends, told which one started. */
  const push = async (name: string, revision: string, { queue = false, hold = async (_check: string) => {} } = {}) => {
    const ran: string[] = [], cancelled: string[] = [], ref = queue ? `refs/effect-ci/queue/main/${revision}` : `refs/heads/${name}`;
    const { failure } = await run({ repository: "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git", revision, ref, ...(queue ? { queue: { base: "main" } } : {}) }, {
      plan: () => planOf(queue ? "merge_group" : "push", ref), environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts },
      store: { landed: async (_repo: string, on: string, commit: string) => on === "main" && landed.includes(commit), landings: async () => landed, forRepository: async () => [] },
      object: (kind, id) => kind === "Branch" ? branch(id) : undefined,
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        const { listeners } = options.coordinator as unknown as { readonly listeners: Set<(event: BranchEvent) => void> };
        const result = await runSuperseded({ ...options, subscribe: async listener => { listeners.add(listener); return async () => { listeners.delete(listener); }; } }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
          execute: async () => { ran.push(stepId); await hold(stepId); return { exitCode: 0, stdout: "", stderr: "" }; },
          readFile: async (path: string) => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/app.txt`], readDirs: [], writes: [] }) });
        if (result.exitCode === supersededExitCode) cancelled.push(stepId);
        return result;
      },
    }, name === "main" && !queue ? landedRunId("app", "main", revision) : `run-${++runs}`);
    if (queue && !failure) landed.unshift(revision);
    return { ran: ran.sort(), cancelled: cancelled.sort(), passed: failure === undefined };
  };
  const commit = (files: Readonly<Record<string, string>>) => {
    const entries = Object.entries(files).map(([name, text]) => ({ name, type: "blob", mode: "100644", hash: sha(text) })), hash = sha(JSON.stringify(entries)), id = sha(`${commits.size} ${hash}`);
    trees.set(hash, entries); commits.set(id, hash);
    return id;
  };
  return { commit, push };
};
const all = ["build", "lint", "test"], passed = (ran: ReadonlyArray<string>) => ({ ran, cancelled: [], passed: true });

test("two workflows for one push never cancel each other; a newer push cancels only its own branch's work", async t => {
  const { commit, push } = host(t, `const a = CI.workflow("a", function* () { yield* lint; yield* build })
const b = CI.workflow("b", function* () { yield* test; yield* build })
export default CI.on({ Push: CI.all([a, b]) })\n`);
  assert.deepEqual(await push("one", commit({ "app.txt": "1" })), passed(all), "build, which both ask for, ran once");
  const older = commit({ "app.txt": "2" });
  let running = 0, startedAll = () => {}, endOther = () => {};
  const started = new Promise<void>(resolve => { startedAll = resolve; }), other = new Promise<void>(resolve => { endOther = resolve; });
  const holding = (until: Promise<void>) => async (check: string) => { if (check === "build") return; if (++running === 4) startedAll(); await until; };
  const one = push("one", older, { hold: holding(new Promise(() => {})) }), two = push("two", older, { hold: holding(other) });
  await started;
  assert.deepEqual(await push("one", commit({ "app.txt": "3" })), passed(all));
  assert.deepEqual(await one, { ran: ["lint", "test"], cancelled: ["lint", "test"], passed: false });
  endOther();
  assert.deepEqual(await two, passed(all), "the other branch's run of the same commit went on");
});

test("the queue checks, main's push only deploys", async t => {
  const { commit, push } = host(t, `export const deploy = CI.step("deploy", function* () { yield* build; yield* (yield* CI.workspace).exec("echo deploy") })
const checks = CI.all([lint, test, build])
export default CI.on({ MergeQueue: checks, Push: ({ branch }) => branch === "main" ? deploy : checks })\n`);
  const first = commit({ "app.txt": "1" });
  assert.deepEqual(await push("main", first, { queue: true }), passed(all));
  assert.deepEqual(await push("main", first), passed(["deploy"]));
  const next = commit({ "app.txt": "1", "readme.md": "2" });
  assert.deepEqual(await push("feature", next), passed([]), "nothing the checks read changed");
});
