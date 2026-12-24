// A changed push reruns only what changed, in the merge queue too: the host's real run
// (EffectCIWorkflow) of each candidate, with each check's real supersession in its Container.
import { checkEndLines } from "./git-endpoint.ts";
import { plannedSteps } from "./plan.test-support.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BranchState, reusedResult, runSuperseded } from "../../../packages/cloudflare/src/branch-supersede.ts";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import * as Effect from "effect/Effect";
import { planProgram } from "./plan-runtime.ts";
import { splitPlan } from "./standalone-program.ts";
import { dispatchArtifactsPush, forcedRun, landedRunId, startLandedRun, startQueueRun } from "./artifacts-push.ts";
import { commitChecks } from "./commit-checks.ts";
import { dependencyKey, type DependencySource } from "./dependency-image.ts";
import { type CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import { queueNamespace, signReceipt } from "./check-receipts.ts";
import { run, type Platform } from "./standalone-run.test-support.ts";

type Entry = { readonly name: string; readonly type: string; readonly mode: string; readonly hash: string };
const sha = (text: string) => createHash("sha1").update(text).digest("hex");

/** An Artifacts repository: each commit is its files. */
const repository = () => {
  const commits = new Map<string, string>(), trees = new Map<string, Entry[]>(), blobs = new Map<string, string>();
  const tree = (files: Readonly<Record<string, string>>): string => {
    const names = [...new Set(Object.keys(files).map(path => path.split("/")[0]!))].sort();
    const entries = names.map((name): Entry => name in files ? { name, type: "blob", mode: "100644", hash: sha(files[name]!) }
      : { name, type: "tree", mode: "040000", hash: tree(Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith(`${name}/`)).map(([path, text]) => [path.slice(name.length + 1), text]))) });
    const hash = sha(JSON.stringify(entries));
    trees.set(hash, entries);
    for (const text of Object.values(files)) blobs.set(sha(text), text);
    return hash;
  };
  return {
    commit: (files: Readonly<Record<string, string>>) => { const hash = tree(files), id = sha(`${commits.size} ${hash}`); commits.set(id, hash); return id; },
    artifacts: { get: async () => ({ info: async () => ({ defaultBranch: "main" }), log: async () => [],
      readCommit: async (id: string) => commits.has(id) ? { treeHash: commits.get(id) } : null, readTree: async (hash: string) => trees.get(hash) ?? null,
      readBlob: async (hash: string) => blobs.has(hash) ? new Response(blobs.get(hash)) : null,
      createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) } as unknown as Artifacts,
  };
};

const storage = (records: string[] = []) => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) { values.set(name, structuredClone(entry)); records.push(name + JSON.stringify(entry)); } },
    delete: async (keys: ReadonlyArray<string>) => { for (const name of keys) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};

/** One host's queue and main. Each check reads check.mjs and its own folder, and check-a the variables `names`. */
const mergeQueue = (names: ReadonlyArray<string> = []) => {
  const { commit, artifacts } = repository();
  const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
  const branches = new Map<string, BranchState>(), landed: string[] = [];
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  let runs = 0;
  /** The queue's run of `revision`, and main's once it landed: the checks that started a Container. */
  const push = async (revision: string, { fails, queue = true }: { readonly fails?: string; readonly queue?: boolean } = {}) => {
    const { started, failure } = await run({ repository: url, revision, ...(queue ? { ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } } : { ref: "refs/heads/main" }) }, {
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts },
      store: { landed: async (_repo: string, _branch: string, commit: string) => landed.includes(commit), landings: async () => landed },
      object: (name, id) => name === "Branch" ? branch(id) : undefined,
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        const folder = stepId.at(-1);
        await runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables,
          execute: async () => ({ exitCode: fails === stepId ? 1 : 0, stdout: "", stderr: "" }), interrupt: async () => {},
          readFile: async (path: string) => path.includes("variables-") ? JSON.stringify(folder === "a" ? names : []) : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: fails === stepId ? 1 : 0, incomplete: null, followed: true, reads: [`${root}/check.mjs`, `${root}/${folder}/input.txt`], readDirs: [], writes: [] }) });
      },
    }, `run-${++runs}`);
    assert.equal(failure, undefined, String(failure));
    if (queue && !fails) landed.unshift(revision);
    return started.flatMap(name => name.match(/:step=(.*)$/)?.[1] ?? []);
  };
  return { commit, push };
};
const inputs = { "check.mjs": "", "a/input.txt": "1", "b/input.txt": "1" };

test("a queued commit that changes only b/ reruns only check-b; after a failed commit too", async () => {
  const { commit, push } = mergeQueue(), files = inputs;
  const first = commit(files);
  assert.deepEqual(await push(first), ["check-a", "check-b"]);
  assert.deepEqual(await push(first, { queue: false }), [], "main's run takes the passes that landed it");
  await push(commit({ ...files, "b/input.txt": "broken" }), { fails: "check-b" });
  const second = commit({ ...files, "b/input.txt": "2" });
  assert.deepEqual(await push(second), ["check-b"], "check-a read nothing the push changed");
  assert.deepEqual(await push(second, { queue: false }), []);
  assert.deepEqual(await push(commit({ ...files, "b/input.txt": "2" })), [], "an empty commit runs nothing");
});

// The host gives a run no GITHUB_SHA: the commit is EFFECT_CI_REVISION.
for (const name of ["GITHUB_REF", "EFFECT_CI_REVISION"]) test(`a queued check that reads ${name} runs again for another commit`, async () => {
  const { commit, push } = mergeQueue([name]);
  assert.deepEqual(await push(commit(inputs)), ["check-a", "check-b"]);
  assert.deepEqual(await push(commit({ ...inputs, "readme.md": "2" })), ["check-a"], "check-b read nothing of the commit");
});

const receiptKey = JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }));
/** Main of one repository, whose `ship` asks for an approval, then ships. Its Containers answer as the CLI does.
 * With `behind`, `ship` only asks: those steps, each after the one before it and reading `<step>.txt`, do what was approved.
 * `nightly` is one a push and the queue skip. */
const approvals = (records: string[] = [], outputs: unknown[] = [], behind: ReadonlyArray<string> = []) => {
  const { commit, artifacts } = repository();
  const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
  const branches = new Map<string, BranchState>(), landed: string[] = [];
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage(records)), { nudge: async () => {} })).get(id)!;
  const plan = JSON.stringify({ plan: plannedSteps([{ id: "ship", target: "ship", dependencies: [], after: [], secrets: behind.length ? [] : ["TOKEN", "CLOUDFLARE_API_TOKEN"] },
    ...behind.map((id, index) => ({ id, secrets: id.endsWith("deploy") ? ["TOKEN", "CLOUDFLARE_API_TOKEN"] : [], target: id, dependencies: [], after: [behind[index - 1] ?? "ship"], ...(id.startsWith("nightly") ? { condition: { _tag: "event", oneOf: ["Schedule"] } } : {}), ...(id.startsWith("always") ? { always: true } : {}) }))]) });
  let runs = 0, revision = "";
  /** The run of `files`: how often a person was asked, and how often it shipped. */
  return async (files: Readonly<Record<string, string>>, { title = "Ship it?", answer = "approved" as "approved" | "rejected" | "timeout", lands = true, late = false, asks = true, broken = "", exits = 0,
    ends = "passes" as "passes" | "fails" | "stops", ref = "refs/heads/main", queue = false, rerun = false, version = "1.2.3", token = "one", rotated = "", account = "0".repeat(32), signing = receiptKey, force = false, schedule = undefined as object | undefined,
    /** On a host with dependency images: the commit's own is ready, or its checks install. */
    dependencies = undefined as "image" | "install" | undefined } = {}) => {
    if (!rerun) revision = commit(files);
    let asked = 0, shipped = 0;
    const image = dependencies === "image" ? await dependencyKey(await artifacts.get("app") as unknown as DependencySource, revision, version) : undefined;
    assert.ok(!image || "key" in image, JSON.stringify(image));
    const did: string[] = [];
    if (lands && !rerun) landed.splice(late ? 1 : 0, 0, revision);
    const { failure, output } = await run({ repository: url, revision, ...(queue ? { ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } } : { ref }), ...(force ? { force } : {}), ...(schedule ? { schedule } : {}) }, {
      plan: () => plan, objectEnvironment: rotated ? { EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: rotated, hosts: ["api.example.com"] }) } : {},
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, EFFECT_CI_CLI_VERSION: version, EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: token, hosts: ["api.example.com"] }), EFFECT_CI_DEPLOY_ACCOUNT_ID: account, CLOUDFLARE_DEPLOY_TOKEN: "minted", ...(dependencies ? { CLOUDFLARE_CONTAINERS_TOKEN: "containers" } : {}),
        ...(signing ? { EFFECT_CI_RECEIPT_KEY: signing } : {}) },
      store: { landed: async (_repo: string, name: string, commit: string) => name === "main" && landed.includes(commit), landings: async () => landed, forRepository: async () => [],
        dependencyImage: async () => image && { image: { key: image.key, ref: "registry/app@sha256:1", name: "dependencies-1" } } },
      object: (name, id) => name === "Branch" ? branch(id) : undefined,
      onApproval: name => { if (!name.includes("(wait ")) asked++; if (answer === "timeout") throw Error("Timed out waiting for the event"); return answer; },
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        if (behind.includes(stepId)) return runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
          execute: async () => { did.push(stepId); return { exitCode: stepId === broken ? 1 : 0, stdout: "", stderr: "" }; },
          readFile: async (path: string) => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: stepId === broken ? 1 : 0, incomplete: null, followed: true, reads: [`${root}/${stepId}.txt`], readDirs: [], writes: [] }) });
        // As the CLI does: the decision counts only for the request it was given for.
        const key = sha(title).slice(0, 16), approved = !asks || command.includes(`${CIInternal.approvedRequestEnvironmentName("ship")}=${key}`);
        assert.ok(!command.includes(token), "a secret's value is never in a command");
        const exitCode = !approved ? 4 : ends === "fails" ? 1 : exits;
        return runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
          execute: async () => {
            if (approved) shipped++;
            if (approved && ends === "stops") throw Error("Container stopped");
            return { exitCode, stdout: "", stderr: approved ? "" : `${CIInternal.approvalRequestMarker}${JSON.stringify({ stepId: "ship", title, summary: "", key })}\n` };
          },
          // Only what follows the approval reads ship.txt.
          readFile: async (path: string) => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode, incomplete: null, followed: true, reads: [`${root}/app.txt`, `${root}/pnpm-lock.yaml`, ...(approved ? [`${root}/ship.txt`] : [])], readDirs: [], writes: [] }) })
          .catch(() => ({ error: "Container stopped" }));
      },
    }, `approval-${++runs}`);
    outputs.push(output);
    return `${failure ? "failed" : "passed"}: asked ${asked}, ${behind.length ? `ran ${did.join(" and ") || "nothing"}` : `shipped ${shipped}`}`;
  };
};
const files = { "app.txt": "1", "readme.txt": "1", "ship.txt": "1", "pnpm-lock.yaml": "1" };
const ran = "passed: asked 1, shipped 1", again = "passed: asked 0, shipped 0";

test("main doesn't ask again when the same request was approved and nothing the step read changed since", async () => {
  const push = approvals();
  assert.equal(await push(files), ran);
  assert.equal(await push({ ...files, "readme.txt": "2" }), again, "it read nothing that changed");
  assert.equal(await push({ ...files, "readme.txt": "3" }), again, "and again, from the reused pass");
  assert.equal(await push({ ...files, "readme.txt": "4" }, { force: true }), ran, "a run by hand asks");
  assert.equal(await push({ ...files, "readme.txt": "5" }), again);
});

test("main asks again when anything the person approved may differ", async t => {
  const next = { ...files, "readme.txt": "2" };
  type Options = Parameters<ReturnType<typeof approvals>>[1];
  const changes: ReadonlyArray<readonly [string, typeof files, Options]> = [
    ["a file it read", { ...files, "app.txt": "2" }, {}],
    ["a file only the part after the approval reads", { ...files, "ship.txt": "2" }, {}],
    ["a package version", { ...files, "pnpm-lock.yaml": "2" }, {}],
    ["the image or the CLI in it", next, { version: "1.2.4" }],
    ["the question", next, { title: "Ship 2.0?" }],
    ["a secret it declares", next, { token: "two" }],
    ["the account it deploys to", next, { account: "f".repeat(32) }],
    ["a commit that didn't land", next, { lands: false }],
    ["a scheduled run", next, { schedule: { cron: "0 0 * * *", scheduledTime: 1 } }],
  ];
  for (const [name, changed, options] of changes) await t.test(name, async () => {
    const push = approvals();
    assert.equal(await push(files), ran);
    assert.equal(await push(changed, options), ran);
  });
  await t.test("a push after an approved scheduled run", async () => {
    const push = approvals();
    assert.equal(await push(files, { schedule: { cron: "0 0 * * *", scheduledTime: 1 } }), ran);
    assert.equal(await push(next), ran);
  });
  // An older yes never outlives what came after it, back on its content or on the newer one.
  for (const [name, options, result] of [
    ["was rejected", { answer: "rejected" }, /^failed: asked 1, shipped 0/], ["timed out", { answer: "timeout" }, /^failed: asked 1, shipped 0/],
    ["was approved, then failed", { ends: "fails" }, /^failed: asked 1/], ["was approved, then stopped", { ends: "stops" }, /^failed: asked 1/],
  ] as ReadonlyArray<readonly [string, Options, RegExp]>) for (const changed of [{ ...files, "app.txt": "2" }, next]) await t.test(`the last request ${name}, ${changed === next ? "on the same inputs" : "on other inputs"}`, async () => {
    const push = approvals();
    assert.equal(await push(files), ran);
    assert.match(await push(changed, { ...options, ...(changed === next ? { token: "two" } : {}) }), result);
    assert.equal(await push(files), ran, "the first content again");
  });
});

// `yield* approve; yield* build; yield* deploy`: `approve` read nothing that changed, but what it approved did.
test("an approval in a step of its own is asked again when what comes behind it changed", async t => {
  const main = async (behind: ReadonlyArray<string>) => { const push = approvals([], [], behind); await push({ ...files, "deploy.txt": "1" }); return push; };
  const next = { ...files, "deploy.txt": "2" }, asked = "passed: asked 1, ran deploy";
  assert.equal(await (await main(["deploy"]))(next), asked);
  assert.equal(await (await main(["build", "deploy"]))(next), asked);
  await t.test("not again for the same commit", async () => {
    const push = await main(["deploy"]);
    assert.equal(await push(next), asked);
    assert.equal(await push(next, { rerun: true }), "passed: asked 0, ran nothing");
  });
  const quiet = "passed: asked 0, ran nothing", first = { ...files, "deploy.txt": "1" }, readme = { ...first, "readme.txt": "2" };
  await t.test("not again when nothing new would ship: an empty commit, or a file none of them read", async () => {
    const push = await main(["build", "deploy"]);
    assert.equal(await push(first), quiet, "an empty commit");
    assert.equal(await push(readme), quiet);
    assert.equal(await push({ ...readme, "deploy.txt": "2" }), asked);
  });
  await t.test("again when something else shipped in between", async () => {
    const push = await main(["deploy"]);
    assert.equal(await push(next), asked);
    assert.equal(await push(first), asked, "back on the first content");
  });
  await t.test("a deploy that failed ships again: only the same files count", async () => {
    for (const [changed, result] of [[first, "passed: asked 0, ran deploy"], [readme, asked]] as const) {
      const push = approvals([], [], ["deploy"]);
      assert.equal(await push(first, { broken: "deploy" }), "failed: asked 1, ran deploy");
      assert.equal(await push(changed), result);
    }
  });
  await t.test("a deploy that always runs: only the same files count", async () => {
    const push = await main(["always deploy"]);
    assert.equal(await push(first), "passed: asked 0, ran always deploy");
    assert.equal(await push(readme), "passed: asked 1, ran always deploy");
  });
  for (const [what, changed] of [["secret", { token: "two" }], ["account", { account: "f".repeat(32) }]] as const) await t.test(`again when the ${what} of the deploy changed, on an empty commit`, async () => {
    for (const behind of [["deploy"], ["build", "deploy"], ["always deploy"]]) {
      const deploy = behind.at(-1)!, again = `passed: asked 1, ran ${deploy}`;
      const push = await main(behind);
      assert.equal(await push(first, { ...changed, answer: "rejected" }), "failed: asked 1, ran nothing");
      assert.equal(await push(first, changed), again);
      assert.equal(await push(first, changed), deploy === "deploy" ? quiet : "passed: asked 0, ran always deploy", "once");
      assert.equal(await push(first), again, "and back");
      const failed = approvals([], [], behind);
      await failed(first, { broken: deploy });
      assert.equal(await failed(first, changed), again, "after a failed deploy");
    }
  });
  await t.test("a refusal stays one", async () => {
    const push = await main(["build", "deploy"]);
    for (const rerun of [false, true]) assert.equal(await push(next, { answer: "rejected", rerun }), "failed: asked 1, ran nothing");
  });
  await t.test("in the merge queue", async () => {
    const push = approvals([], [], ["deploy"]);
    assert.equal(await push({ ...files, "deploy.txt": "1" }, { queue: true }), asked);
    assert.equal(await push(next, { queue: true }), asked);
    assert.equal(await push({ ...files, "deploy.txt": "3" }, { queue: true, answer: "rejected" }), "failed: asked 1, ran nothing");
  });
  await t.test("on a new branch", async () => {
    const push = await main(["deploy"]);
    assert.equal(await push(next, { ref: "refs/heads/feature", lands: false }), asked);
    assert.equal(await push({ ...files, "deploy.txt": "3" }, { ref: "refs/heads/feature", lands: false }), asked);
  });
});

test("a step the event skips never lets the one behind it start before what's ahead of both", async t => {
  for (const between of [["nightly"], ["nightly", "nightly-2"]]) for (const queue of [false, true]) await t.test(`${between.join(" and ")}${queue ? " in the merge queue" : ""}`, async () => {
    const push = approvals([], [], [...between, "deploy"]), next = { ...files, "deploy.txt": "2" };
    assert.equal(await push(files, { queue, answer: "rejected" }), "failed: asked 1, ran nothing");
    assert.equal(await push(next, { queue }), "passed: asked 1, ran deploy");
    assert.equal(await push({ ...next, "app.txt": "3", "deploy.txt": "3" }, { queue, asks: false, ends: "fails" }), "failed: asked 0, ran nothing", "a failing test ahead");
  });
});

test("an approval never counts from a commit that didn't land, or on another branch", async () => {
  const unlanded = approvals();
  assert.equal(await unlanded(files, { lands: false }), ran);
  assert.equal(await unlanded({ ...files, "readme.txt": "2" }), ran);
  const feature = approvals();
  for (const readme of ["1", "2"]) assert.equal(await feature({ ...files, "readme.txt": readme }, { ref: "refs/heads/feature" }), ran);
});

test("a yes never counts an older pass, from before something else shipped", async t => {
  for (const [name, a, b] of [["the same question", "Ship it?", "Ship it?"], ["a question that names the version", "Ship A?", "Ship B?"]] as const) await t.test(name, async () => {
    const push = approvals();
    assert.equal(await push(files, { title: a }), ran);
    assert.equal(await push({ ...files, "app.txt": "2" }, { title: b }), ran);
    assert.equal(await push(files, { title: a }), ran, "B is what shipped last");
    assert.equal(await push({ ...files, "readme.txt": "2" }, { title: a }), again, "and now A is");
  });
  await t.test("a refusal in between", async () => {
    const push = approvals();
    assert.equal(await push(files), ran);
    assert.equal(await push({ ...files, "app.txt": "2" }, { answer: "rejected" }), "failed: asked 1, shipped 0");
    assert.equal(await push(files), ran);
  });
});

for (const [name, how] of [
  ["changes a file", {}],
  ["also changes the image, its dependencies or the CLI", { version: "1.2.4" }],
  ["fails halfway", { ends: "fails" }],
  ["loses its Container halfway", { ends: "stops" }],
] as const) test(`a revert deploys the older commit's files again, after a commit that ${name}`, async () => {
  const push = approvals(), plain = { asks: false }, shipped = "passed: asked 0, shipped 1";
  assert.equal(await push(files, plain), shipped);
  assert.match(await push({ ...files, "app.txt": "2" }, { ...plain, ...how }), /asked 0, shipped [1-9]/);
  assert.equal(await push(files, plain), shipped, "the older files are live again");
  assert.equal(await push({ ...files, "readme.txt": "2" }, plain), "passed: asked 0, shipped 0", "and an unchanged deploy is still reused");
});

test("POST /runs forces its run, whatever its body asks", async () => {
  const post = (body: string) => forcedRun(new Request("https://host.invalid/runs", { method: "POST", headers: { authorization: "Bearer token" }, body }));
  const forced = await post(JSON.stringify({ repository: "r", revision: "a" }));
  assert.deepEqual([await forced.json(), forced.headers.get("authorization")], [{ repository: "r", revision: "a", force: true }, "Bearer token"]);
  assert.equal(await (await post("not json")).text(), "not json", "the run route refuses it");
});

test("a run started by hand ships again, though its commit's own pass still matches, and its result replaces that pass", async () => {
  const { commit, artifacts } = repository();
  const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
  const branches = new Map<string, BranchState>(), landed: string[] = [];
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  let runs = 0;
  /** Which checks ran on `revision`: in the queue, or on main as its push or a run by hand. */
  const start = async (revision: string, how: "queue" | "push" | "hand", fails = false) => {
    const ran: string[] = [];
    await run({ repository: url, revision, ...(how === "queue" ? { ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } } : { ref: "refs/heads/main" }), ...(how === "hand" ? { force: true } : {}) }, {
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts },
      store: { landed: async (_repo: string, _branch: string, commit: string) => landed.includes(commit) },
      object: (name, id) => name === "Branch" ? branch(id) : undefined,
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        const exitCode = fails ? 1 : 0;
        return runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
          execute: async () => { ran.push(stepId); return { exitCode, stdout: "", stderr: "" }; },
          readFile: async (path: string) => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode, incomplete: null, followed: true, reads: [`${root}/app.txt`], readDirs: [], writes: [] }) });
      },
    }, `hand-${++runs}`);
    if (how === "queue") landed.unshift(revision);
    return ran.sort();
  };
  const both = ["check-a", "check-b"];
  const [a, b] = [commit({ "app.txt": "A" }), commit({ "app.txt": "B" })];
  for (const revision of [a, b]) {
    assert.deepEqual(await start(revision, "queue"), both);
    assert.deepEqual(await start(revision, "push"), [], "the queue's pass of this commit");
  }
  assert.deepEqual(await start(a, "hand"), both, "A ships again");
  assert.deepEqual(await start(a, "hand"), both, "and each time it is asked");
  const same = commit({ "app.txt": "A", "readme.txt": "" });
  assert.deepEqual(await start(same, "push"), [], "its pass counts like any other");
  assert.deepEqual(await start(same, "hand", true), both);
  assert.deepEqual(await start(commit({ "app.txt": "A" }), "push"), both, "a forced failure replaces the older pass");
});

test("a changed secret or deploy account ships again, and no record holds the value", async () => {
  const records: string[] = [], push = approvals(records), plain = { asks: false }, shipped = "passed: asked 0, shipped 1", reused = "passed: asked 0, shipped 0";
  assert.equal(await push(files, plain), shipped);
  assert.equal(await push({ ...files, "readme.txt": "2" }, plain), reused);
  assert.equal(await push({ ...files, "readme.txt": "3" }, { ...plain, token: "other-value" }), shipped, "a new secret value");
  assert.equal(await push({ ...files, "readme.txt": "4" }, { ...plain, token: "other-value" }), reused);
  assert.equal(await push({ ...files, "readme.txt": "5" }, { ...plain, token: "other-value", account: "f".repeat(32) }), shipped, "a new account");
  assert.ok(records.length > 0);
  for (const value of ["other-value", createHash("sha256").update("other-value").digest("hex"), "f".repeat(32)]) assert.ok(!records.some(record => record.includes(value)), value);
});

test("a secret changed while a run is going: what it shipped with is recorded, so the next run ships the new one", async () => {
  const push = approvals(), plain = { asks: false };
  // The Workflow gave the command "one"; the check's Object, started since, has "two".
  assert.equal(await push(files, { ...plain, token: "one", rotated: "two" }), "passed: asked 0, shipped 1");
  assert.equal(await push({ ...files, "readme.txt": "2" }, { ...plain, token: "two" }), "passed: asked 0, shipped 1");
  assert.equal(await push({ ...files, "readme.txt": "3" }, { ...plain, token: "two" }), "passed: asked 0, shipped 0");
});

test("an older commit's deploy that a newer one beat shows as replaced, with the newer run, and only the host can say so", async () => {
  const outputs: any[] = [], push = approvals([], outputs), plain = { asks: false };
  await push(files, plain);
  assert.equal(await push({ ...files, "app.txt": "3" }, plain), "passed: asked 0, shipped 1");
  // It landed before that one, and its run gets to the deploy after it.
  assert.equal(await push({ ...files, "app.txt": "2" }, { ...plain, late: true }), "passed: asked 0, shipped 0");
  const { nodes } = outputs.at(-1), ship = nodes.find((node: any) => node.id === "ship");
  assert.equal(ship.status, "skipped");
  assert.match(ship.replacedBy.commit, /^[0-9a-f]{40}$/);
  assert.match(ship.replacedBy.run, /^artifacts-landed-app-/);
  const checks = commitChecks("run", { status: "complete", output: outputs.at(-1) });
  assert.deepEqual([checks.status, checks.replacedBy], ["replaced", ship.replacedBy]);
  // A command that ends the same way by itself failed.
  assert.equal(await push({ ...files, "app.txt": "4" }, { ...plain, exits: 130 }), "failed: asked 0, shipped 1");
});

/** One repository's main and branches: which checks ran, with what each read. */
const branching = () => {
  const { commit, artifacts } = repository(), landed: string[] = [], branches = new Map<string, BranchState>();
  const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  const nodes = [{ id: "check-a", dependencies: [], after: [] }, { id: "check-b", dependencies: [], after: [], secrets: ["TOKEN"] }];
  let runs = 0;
  return async (name: string, files: Readonly<Record<string, string>>, { lands = name === "main", hand = false, fails = false, traced = true, asks = false, always = false, version = "1.2.3", names = [] as ReadonlyArray<string> } = {}) => {
    const revision = commit(files), ran: string[] = [];
    if (lands) landed.unshift(revision);
    await run({ repository: url, revision, ref: `refs/heads/${name}` }, {
      plan: () => JSON.stringify({ plan: plannedSteps(nodes.map(node => ({ ...node, target: node.id === "check-a" ? "checkA" : "checkB", ...(always ? { always } : {}) }))) }),
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: "one", hosts: ["api.example.com"] }), EFFECT_CI_CLI_VERSION: version },
      store: { landed: async (_repo: string, branch: string, commit: string) => branch === "main" && landed.includes(commit), landings: async () => landed, forRepository: async () => [] },
      object: (kind, id) => kind === "Branch" ? branch(id) : undefined, onApproval: () => "approved",
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        const asking = (asks || stepId === "approve" || stepId === "release") && !command.includes(CIInternal.approvedRequestPrefix), exitCode = asking ? 4 : fails ? 1 : 0;
        return runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
          execute: async () => { if (!asking) ran.push(stepId); return { exitCode, stdout: "", stderr: asking ? `${CIInternal.approvalRequestMarker}${JSON.stringify({ stepId, title: "Ship?", summary: "", key: "0123456789abcdef" })}\n` : "" }; },
          readFile: async (path: string) => path.includes("variables-") ? JSON.stringify(names) : !traced ? undefined : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode, incomplete: null, followed: true, reads: [`${root}/app.txt`], readDirs: [], writes: [] }) });
      },
    }, name === "main" && !hand ? landedRunId("app", "main", revision) : `branch-${++runs}`);
    return ran.sort();
  };
};
const tree = { "app.txt": "1", "readme.txt": "1" }, both = ["check-a", "check-b"];

test("a new branch reuses what main's push passed, but never a step that is granted a secret, and gives main nothing", async () => {
  const push = branching();
  assert.deepEqual(await push("main", tree), both);
  assert.deepEqual(await push("feature", { ...tree, "readme.txt": "2" }), ["check-b"]);
  assert.deepEqual(await push("feature", { ...tree, "readme.txt": "3" }), [], "then its own passes count, as ever");
  assert.deepEqual(await push("feature", { ...tree, "app.txt": "2" }), both);
  assert.deepEqual(await push("other", { ...tree, "app.txt": "2" }), both, "one branch's pass never counts for another");
  assert.deepEqual(await push("main", { ...tree, "app.txt": "2" }), both, "nor for main");
});

test("a new branch runs a check itself when main's pass may not be of the same thing", async t => {
  type Options = Parameters<ReturnType<typeof branching>>[2];
  for (const [name, onMain, files, onBranch] of [
    ["the branch changed a file it read", {}, { ...tree, "app.txt": "2" }, {}],
    ["another image or CLI", {}, tree, { version: "1.2.4" }],
    ["main's commit never landed", { lands: false }, tree, {}],
    ["main's run was started by hand", { hand: true }, tree, {}],
    ["it failed on main", { fails: true }, tree, {}],
    ["what it read on main isn't known", { traced: false }, tree, {}],
    ["it read which branch it is on", { names: ["GITHUB_REF"] }, tree, {}],
    ["it read which commit it is on", { names: ["EFFECT_CI_REVISION"] }, tree, {}],
    ["it asks for an approval", { asks: true }, tree, { asks: true }],
    ["a CI.always step", { always: true }, tree, { always: true }],
  ] as ReadonlyArray<readonly [string, Options, typeof tree, Options]>) await t.test(name, async () => {
    const push = branching();
    await push("main", tree, onMain);
    assert.deepEqual(await push("feature", files, onBranch), both);
  });
  await t.test("main's newest attempt failed", async () => {
    const push = branching();
    await push("main", tree);
    await push("main", { ...tree, "app.txt": "2" }, { fails: true });
    assert.deepEqual(await push("feature", tree), both);
  });
});

/** A commit from its branch's push through the merge queue to main, each run started as the host starts it. check-b is granted a secret. */
/** `project`: its dependency image, on a host that has them. */
/** `more`: what else the host has, and `onContainer`, every call to a run's Containers. */
const landing = (project?: { image?: { readonly key: string; readonly ref: string; readonly name: string } }, more: { readonly environment?: object; readonly store?: object; readonly onContainer?: Platform["onContainer"] } = {}) => {
  const { commit, artifacts } = repository(), landed: string[] = [], slots: string[] = [], branches = new Map<string, BranchState>(), index = new Map<string, string>();
  const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  const store = { landed: async (_repo: string, name: string, commit: string) => name === "main" && landed.includes(commit), landings: async () => landed, forRepository: async () => [],
    runFor: async (_repo: string, key: string) => index.get(key), setRunFor: async (_repo: string, key: string, id: string) => { index.set(key, id); }, dependencyImage: async () => project && { image: project.image },
    acquire: async (_run: string, step: string) => { slots.push(step); return true; }, ...more.store };
  const binding = { get: async () => ({ ...await artifacts.get("app"), info: async () => ({ defaultBranch: "main", remote: url }), [Symbol.dispose]() {} }) } as unknown as Artifacts;
  const environment = { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: binding, ...(project ? { EFFECT_CI_DEPLOY_ACCOUNT_ID: "0".repeat(32), CLOUDFLARE_CONTAINERS_TOKEN: "containers" } : {}), ...more.environment };
  const created: Array<{ readonly id: string; readonly params: object }> = [], ended = new Map<string, string>();
  const workflow = { create: async (made: { id: string; params: object }) => { created.push(made); }, get: async (id: string) => { if (!ended.has(id)) throw Error("no such run"); return { status: async () => ({ status: ended.get(id) }) }; } } as never;
  type Options = { readonly fails?: string; readonly traced?: boolean; readonly asks?: boolean; readonly always?: boolean; readonly force?: boolean; readonly version?: string; /** Or what the real CLI says, which then is the check. */ readonly names?: ReadonlyArray<string> | ((check: string, given: Readonly<Record<string, string>>) => ReadonlyArray<string>); readonly reads?: string; readonly lists?: ReadonlyArray<string>; readonly secrets?: ReadonlyArray<string>; readonly plan?: (container: string) => string; readonly no?: () => void; readonly report?: string };
  let said: ReadonlyArray<{ check: string; because?: object }> = [];
  /** Runs what the host started last: which checks ran. */
  const execute = async ({ id, params }: { readonly id: string; readonly params: object }, { fails, traced = true, asks = false, always = false, force = false, version = "1.2.3", names = [], reads = "app.txt", lists = [], secrets = ["TOKEN"], plan, no, report }: Options = {}) => {
    const ran: string[] = [];
    const nodes = [{ id: "check-a", target: "checkA" }, { id: "check-b", target: "checkB", secrets }].map(node => ({ ...node, dependencies: [], after: [], ...(always ? { always } : {}) }));
    const { failure, ends } = await run({ ...params, ...(force ? { force } : {}) }, {
      plan: name => plan?.(name) ?? JSON.stringify({ plan: { plan: { nodes, next: { asked: nodes.map(({ id }) => id), passes: true, checks: nodes.map(({ id }) => ({ id, after: [], runs: [id] })) } } } }), environment: { ...environment, EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: "one", hosts: ["api.example.com"] }), EFFECT_CI_CLI_VERSION: version }, store, ...(report ? { report } : {}), ...(more.onContainer ? { onContainer: more.onContainer } : {}),
      object: (kind, id) => kind === "Branch" ? branch(id) : undefined, onApproval: () => { no?.(); return no ? "rejected" : "approved"; },
      onCommand: (_container, command) => { if (command.includes(CIInternal.undoVariable)) ran.push("undo"); },
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        const asking = (asks || stepId === "approve" || stepId === "release") && !command.includes(CIInternal.approvedRequestPrefix), exitCode = asking ? 4 : fails === stepId ? CIInternal.checkExit.own : 0;
        // As the Container's Object does: the reason goes with the result.
        let because: object | undefined, told: ReadonlyArray<string> = typeof names === "function" ? [] : names;
        const result = await runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {}, because: why => { because = why; },
          execute: async () => { if (!asking) ran.push(stepId); if (typeof names === "function") told = names(stepId, await options.variables!.plain!()); return { exitCode, stdout: "", stderr: asking ? `${CIInternal.approvalRequestMarker}${JSON.stringify({ stepId, title: "Ship?", summary: "", key: "0123456789abcdef" })}\n${no ? `${CIInternal.approvalUndoMarker}["undo"]\n` : ""}` : "" }; },
          readFile: async (path: string) => path.includes("variables-") ? JSON.stringify(told) : !traced ? undefined : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode, incomplete: null, followed: true, reads: [`${root}/${reads}`], readDirs: lists.map(folder => `${root}/${folder}`), writes: [] }) });
        return { ...result, ...(because ? { because } : {}) };
      },
    }, id);
    ended.set(id, failure ? "errored" : "complete");
    said = Object.values(ends).map(end => end as { check: string; because?: object });
    return ran.sort();
  };
  return {
    commit, landed, artifacts,
    /** What the last run's ends say of why its checks ran. */
    said: () => Object.fromEntries(said.map(({ check, because }) => [check, because])),
    /** What a push prints of them. */
    lines: () => said.flatMap(end => checkEndLines(end as never)),
    /** The checks that asked for one of the host's Containers since the last time. */
    slots: () => slots.splice(0).sort(),
    /** Why the checks of `revision` ran that say so, in any of the host's runs. */
    because: async (revision: string) => Object.fromEntries((await Promise.all([...branches.values()].map(async one => [...(await one.storage.list<any>({ prefix: "attempt:" })).values()]))).flat()
      .filter(attempt => attempt.commit === revision && attempt.because).map(({ step, because }) => [JSON.parse(step)[1], because])),
    push: async (name: string, revision: string, options?: Options) => {
      const before = created.length;
      await dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme", repoName: "app" }, payload: { ref: `refs/heads/${name}`, after: revision } }, environment, workflow, store as never);
      return created.length > before ? execute(created.at(-1)!, options) : [];
    },
    queue: async (revision: string, options?: Options) => { await startQueueRun(environment, workflow, store as never, "app", "main", revision); return execute(created.at(-1)!, options); },
    land: async (revision: string, options?: Options) => { landed.unshift(revision); await startLandedRun(environment, workflow, store as never, "app", "main", revision); return execute(created.at(-1)!, options); },
    /** `POST /runs`: whoever starts it chooses its ref. */
    byHand: async (name: string, revision: string, options?: Options) => execute({ id: "7d1f6c1e-1111-4222-8333-444455556666", params: { trigger: "remote", repository: url, ref: `refs/heads/${name}`, revision } }, options),
  };
};

test("a check given a secret that passed on its branch says why the queue runs it again", async () => {
  const { commit, push, queue, said } = landing(), revision = commit(tree);
  await push("feature", revision);
  assert.deepEqual(await queue(revision), ["check-b"]);
  assert.deepEqual(said()["check-b"], { reason: "not-reusable", name: "it is given a secret" });
});

test("after an update, a check says what changed since its newest pass, wherever that one is kept", async () => {
  const { commit, push, queue, land, landed, said } = landing(), change = { reason: "inputs-changed", files: ["app.txt"] };
  const source = (n: number, readme = "1") => commit({ "app.txt": `${n}`, "readme.txt": readme }), secrets: ReadonlyArray<string> = [];
  // Main itself has a record of the checks only from before the update: since then the queue ran them all.
  const lands = async (revision: string, ran: ReadonlyArray<string>) => { assert.deepEqual(await queue(revision, { version: "1.2.4", secrets }), ran); landed.unshift(revision); };
  const before = source(1);
  await queue(before, { secrets });
  await land(before, { secrets });
  await lands(source(2), both);
  assert.deepEqual(said()["check-a"], { reason: "setting-changed", name: "effect-ci", from: "1.2.3", to: "1.2.4" });
  await lands(source(3), both);
  assert.deepEqual(said(), { "check-a": change, "check-b": change });
  await lands(source(3, "2"), []);
  await lands(source(4), both);
  assert.deepEqual(said(), { "check-a": change, "check-b": change });
  // And on a new branch.
  assert.deepEqual(await push("feature", source(5), { version: "1.2.4", secrets }), both);
  assert.deepEqual(said(), { "check-a": change, "check-b": change });
});

test("a check that lists a folder names the file that came or went in it, and the folder when there are many", async () => {
  const { commit, push, said } = landing(), first = { "app.txt": "1", "src/App.tsx": "1", "src/lib/a.ts": "1" }, options = { lists: ["src"], secrets: [] };
  const ran = async (files: Readonly<Record<string, string>>) => { await push("feature", commit(files), options); return said()["check-a"]; };
  await ran(first);
  // The file deeper down is new as well, and no news to the listing.
  assert.deepEqual(await ran({ ...first, "src/bad.ts": "1", "src/lib/b.ts": "1" }), { reason: "inputs-changed", files: ["src/bad.ts"], is: "new" });
  assert.deepEqual(await ran(first), { reason: "inputs-changed", files: ["src/bad.ts"], is: "gone" });
  assert.deepEqual(await ran({ ...first, "src/new/x.ts": "1" }), { reason: "inputs-changed", files: ["src/new/x.ts"], is: "new" });
  assert.deepEqual(await ran({ ...first, ...Object.fromEntries([1, 2, 3, 4].map(n => [`src/${n}.ts`, "1"])) }), { reason: "inputs-changed", files: ["src/"] });
});

test("a check whose approval got a no says who said it, and nothing about how to run it again", async () => {
  const { commit, queue, lines } = landing(), revision = commit(tree), plan = () => JSON.stringify({ plan: plannedSteps([{ id: "ship", target: "ship", dependencies: [], after: [] }]) });
  await queue(revision, { plan, asks: true, no: () => {} });
  assert.match(lines().join("\n"), /^× ship: rejected[^\n]*$/);
});

test("a step with an approval says it asks for one: never that it failed before", async () => {
  const { commit, queue, land, said } = landing(), asks = { reason: "asks-approval" }
  for (const [files, says] of [[tree, asks], [{ ...tree, "app.txt": "2" }, asks], [{ ...tree, "app.txt": "2" }, asks]] as const) {
    const revision = commit(files)
    await queue(revision, { asks: true })
    await land(revision, { asks: true })
    assert.deepEqual(said()["check-b"], says)
  }
});

test("the merge queue takes what the commit's own push passed, and main takes it too, but never a step that is granted a secret", async () => {
  const { commit, push, queue, land } = landing(), revision = commit(tree);
  assert.deepEqual(await push("feature", revision), both);
  assert.deepEqual(await queue(revision), ["check-b"]);
  assert.deepEqual(await land(revision), [], "both passed in the queue");
  const next = commit({ ...tree, "readme.txt": "2" });
  assert.deepEqual(await queue(next), [], "a later commit, from what landed");
});

// `ci merge` squashes the branch into one new commit, which no branch was ever pushed.
test("the merge queue takes what a branch passed for the commit that squashes it", async t => {
  type Options = Parameters<ReturnType<typeof landing>["push"]>[2];
  const readme = { ...tree, "readme.txt": "2" };
  for (const name of ["feature", "another-name"]) await t.test(`from ${name}: only the check with a secret runs`, async () => {
    const { commit, push, queue, land } = landing(), squash = commit(tree);
    assert.deepEqual(await push(name, commit(tree)), both);
    assert.deepEqual(await queue(squash), ["check-b"]);
    assert.deepEqual(await land(squash), []);
  });
  for (const [name, options] of [
    ["it asked Git for the commit", { reads: ".git/HEAD" }],
    ["it asked Git for the history", { reads: ".git/logs/HEAD" }],
    ["it read which commit it is on", { names: ["EFFECT_CI_REVISION"] }],
    ["it read which branch it is on", { names: ["GITHUB_REF"] }],
    ["it asks for an approval", { asks: true }],
  ] as ReadonlyArray<readonly [string, Options]>) await t.test(`not when ${name}`, async () => {
    const { commit, push, queue } = landing();
    await push("feature", commit(tree), options);
    assert.deepEqual(await queue(commit(tree), options), both);
  });
  await t.test("not when main moved, so the files differ", async () => {
    const { commit, push, queue } = landing();
    await push("feature", commit(tree));
    assert.deepEqual(await queue(commit(readme)), both);
  });
  await t.test("not from a run started by hand", async () => {
    const { commit, byHand, queue } = landing();
    assert.deepEqual(await byHand("feature", commit(tree)), both);
    assert.deepEqual(await queue(commit(tree)), both);
  });
  // The check's own run is of the commit before the branch's last one, which changed only the README.
  const app = (text: string, more: object = {}) => ({ ...tree, "app.txt": text, ...more });
  const pushes = async (files: object, last: object, { onMain = [tree] as ReadonlyArray<object>, squash = last, reads = "app.txt" } = {}) => {
    const { commit, push, queue, land, landed } = landing();
    await queue(commit(tree)); await land(commit(tree));
    assert.deepEqual(await push("feature", commit(files as never), { reads }), both);
    const answered = await push("feature", commit(last as never), { reads });
    for (const moved of onMain.slice(1)) landed.unshift(commit(moved as never));
    return { answered, ran: await queue(commit(squash as never), { reads }) };
  };
  const last = app("2", { "readme.txt": "2" });
  await t.test("after a README change on top of what it ran on", async () =>
    assert.deepEqual(await pushes(app("2"), last), { answered: [], ran: ["check-b"] }));
  await t.test("from the README's own commit when it read that", async () =>
    assert.deepEqual(await pushes(app("2"), last, { reads: "readme.txt" }), { answered: both, ran: ["check-b"] }));
  await t.test("after two README changes, the first with the code", async () =>
    assert.deepEqual(await pushes(app("2", { "readme.txt": "2" }), app("2", { "readme.txt": "3" })), { answered: [], ran: ["check-b"] }));
  // Accepted: whoever can push may have forged that pass (SELF-HOST.md).
  await t.test("though the commit it ran on had a file that didn't land", async () =>
    assert.deepEqual(await pushes(app("2", { "evil.txt": "1" }), app("2")), { answered: [], ran: ["check-b"] }));
  await t.test("though main changed a file it never read", async () =>
    assert.deepEqual((await pushes(app("2"), last, { onMain: [tree, { ...tree, "readme.txt": "2" }] })).ran, ["check-b"]));
  await t.test("not when it asks for an approval", async () => {
    const { commit, push, queue } = landing(), asks = { asks: true };
    await push("feature", commit(app("2", { "readme.txt": "2" }) as never), asks);
    await push("feature", commit(app("2", { "readme.txt": "3" }) as never), asks);
    assert.deepEqual(await queue(commit(app("2", { "readme.txt": "3" }) as never), asks), both);
  });
  await t.test("not when main, or a commit ahead in the queue, changed what it read", async () =>
    assert.deepEqual((await pushes(app("2"), last, { onMain: [tree, app("3")], squash: app("3", { "readme.txt": "2" }) })).ran, both));
  await t.test("when nothing landed yet", async () => {
    const { commit, push, queue } = landing();
    await push("feature", commit(tree));
    assert.deepEqual(await push("feature", commit(readme)), []);
    assert.deepEqual(await queue(commit(readme)), ["check-b"]);
  });
  await t.test("not when the last commit with these files failed", async () => {
    const { commit, push, queue } = landing();
    await push("feature", commit(tree));
    await push("other", commit(tree), { fails: "check-a" });
    assert.deepEqual(await queue(commit(tree)), both);
  });
  await t.test("not when a queued commit with these files never landed", async () => {
    const { commit, queue } = landing();
    await queue(commit(tree));
    assert.deepEqual(await queue(commit(tree)), both);
  });
});

// `evil.txt` makes the checks of its commit report whatever it likes. Its author deletes it, and squashes.
test("a pass never holds a step's result from an earlier commit that didn't land", async t => {
  const forged = { ...tree, "evil.txt": "1" }, evidence = { root: ".", inputs: {}, env: {}, set: [] };
  const report = JSON.stringify({ subject: { workflowId: "ci", stepId: "check-a", task: "check-a", command: "true", scope: "inputs" }, evidence });
  // Accepted: whoever can push is trusted that far (SELF-HOST.md). Never with a secret or an approval.
  await t.test("the forged pass itself does count for the clean commit, but not for a check with a secret or an approval", async () => {
    for (const asks of [false, true]) {
      const { commit, push, queue } = landing();
      await push("feature", commit(forged), { asks });
      await push("feature", commit(tree), { asks });
      assert.deepEqual(await queue(commit(tree), { asks }), asks ? both : ["check-b"]);
    }
  });
  await t.test("the clean commit's checks run: they get no result of a step from an earlier run", async () => {
    // Even receipts this host signed: the one of the forged commit's own run in the queue, and the same as its branch's.
    const environment = { EFFECT_CI_RECEIPT_KEY: receiptKey, TASK_CACHE: {} }, receipts: CheckReceipt[] = [], calls: Array<readonly [string, string]> = [];
    let asked = 0;
    const { commit, push, queue, land } = landing(undefined, { environment, onContainer: (name, method, args) => { calls.push([name, `${method} ${JSON.stringify(args)}`]); },
      store: { forRepository: async () => { asked++; return receipts; }, add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); } } });
    const bad = commit(forged), clean = { ...tree, "app.txt": "2" }, given = () => {
      const all = calls.splice(0), names = new Set(all.map(([name]) => name)), text = all.map(([, call]) => call).join("\n");
      return { names, text, evidence: [...new Set([...text.matchAll(/<<'EFFECT_CI_EOF'\\n(.*?)\\nEFFECT_CI_EOF/g)].map(match => match[1]))] };
    };
    assert.deepEqual(await push("feature", bad, { report }), both);
    assert.equal(receipts.length, 0, "the host signs nothing a branch's run reports");
    assert.doesNotMatch(calls.map(([, call]) => call).join("\n"), /^readFile .*host-evidence/m, "so its run doesn't read it");
    await queue(bad, { report });
    assert.match(calls.map(([, call]) => call).join("\n"), /^readFile .*host-evidence/m);
    assert.equal(asked, 0, "no receipt counts for either, so neither looks them up");
    const first = given(), { subject } = receipts[0]!.claim;
    assert.equal(subject.namespace, queueNamespace(bad));
    for (const namespace of ["refs/heads/feature", "feature"]) receipts.push(await signReceipt(environment, { ...subject, namespace }, evidence, "host-run:forged"));
    assert.deepEqual(await push("feature", commit(clean)), both, "they read what it changed");
    const next = given();
    assert.ok(first.names.size && next.names.size && [...next.names].every(name => !first.names.has(name)), "no Container of the forged run");
    assert.deepEqual(next.evidence, ["[]"], "no step to replay");
    assert.doesNotMatch(next.text, /EFFECT_CI_CACHE_|VP_REMOTE_CACHE_URL\\?":|forged/, "no task result to read");
    const squash = commit(clean);
    assert.deepEqual(await queue(squash), ["check-b"], "that pass is the clean commit's own");
    assert.deepEqual(given().evidence, ["[]"]);
    // The same receipt does count for main's run of the very commit it names, once that landed.
    receipts.push(await signReceipt(environment, { ...subject, namespace: queueNamespace(squash) }, evidence, "host-run:own"));
    await land(squash, { always: true });
    assert.match(given().text, /host-run:own/);
  });
});

test("the queue takes a branch's pass only when what changed since is known, and is nothing the check read", async () => {
  const [ran, tip] = ["1".repeat(40), "2".repeat(40)], feature = new BranchState(storage()), root = "/workspace/checkout";
  const check = { stepId: "check-a", command: "# effect-ci run checkA\n", root, cwd: root };
  const options = (coordinator: BranchState, changed: object) => ({ branch: "b", coordinator, environment: "image", changes: async (from: string, to: string) => ({ from, to, files: new Set(), dirs: new Set(), ...changed }),
    subscribe: async () => async () => {}, pushed: async () => ({ coordinator: feature, runs: ["push"] }) }) as unknown as Parameters<typeof runSuperseded>[0];
  await runSuperseded({ ...options(feature, {}), pushed: undefined } as never, { ...check, run: "push", commit: ran, interrupt: async () => {}, execute: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    readFile: async (path: string) => path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/app.txt`], readDirs: [], writes: [] }) } as never);
  const reused = async (changed: object) => !!await reusedResult(options(new BranchState(storage()), changed), { ...check, run: "queue", commit: tip });
  assert.equal(await reused({ files: new Set(["readme.txt"]) }), true);
  assert.equal(await reused({ files: new Set(["app.txt"]) }), false);
  assert.equal(await reused({ unknown: true }), false);
});

// `MergeQueue: test`, and main only deploys: `test` is never a check of main's own.
test("a new branch reuses what the queue passed and landed, when main never ran it as its own", async t => {
  type Options = Parameters<ReturnType<typeof landing>["push"]>[2];
  const only = (id: string, secrets: ReadonlyArray<string> = []) => () => JSON.stringify({ plan: plannedSteps([{ id, target: id === "check-a" ? "checkA" : "deploy", dependencies: [], after: [], secrets }]) });
  const test = { plan: only("check-a") }, readme = { ...tree, "readme.txt": "2" }, app = { ...tree, "app.txt": "2" };
  const landed = async (options: Options = {}, onMain = only("deploy")) => {
    const host = landing(), revision = host.commit(tree);
    assert.deepEqual(await host.queue(revision, { ...test, ...options }), ["check-a"]);
    await host.land(revision, { plan: onMain });
    return host;
  };
  await t.test("an empty commit, and a file it never read", async () => {
    for (const files of [tree, readme]) { const { commit, push } = await landed(); assert.deepEqual(await push("feature", commit(files), test), []); }
  });
  await t.test("the branch gives main and other branches nothing", async () => {
    const { commit, push } = await landed();
    assert.deepEqual(await push("feature", commit(app), test), ["check-a"]);
    assert.deepEqual(await push("other", commit(app), test), ["check-a"]);
  });
  await t.test("not when what it read changed on main since", async () => {
    const { commit, push, queue, landed: commits } = await landed(), next = commit(app);
    await queue(next, { plan: only("deploy") });
    commits.unshift(next);
    assert.deepEqual(await push("feature", commit(tree), test), ["check-a"]);
  });
  await t.test("not from a candidate that never landed", async () => {
    const { commit, push, queue } = landing();
    await queue(commit(tree), test);
    assert.deepEqual(await push("feature", commit(tree), test), ["check-a"]);
  });
  for (const [name, inQueue, onBranch] of [
    ["another image or CLI", {}, { version: "1.2.4" }],
    ["it read which event it runs for", { names: ["EFFECT_CI_EVENT"] }, {}],
    ["what it read isn't known", { traced: false }, {}],
    ["it is granted a secret", { plan: only("check-a", ["TOKEN"]) }, { plan: only("check-a", ["TOKEN"]) }],
    ["it asks for an approval", { asks: true }, { asks: true }],
    ["the branch's run is forced", {}, { force: true }],
  ] as ReadonlyArray<readonly [string, Options, Options]>) await t.test(`not when ${name}`, async () => {
    const { commit, push } = await landed(inQueue);
    assert.deepEqual(await push("feature", commit(tree), { ...test, ...onBranch }), ["check-a"]);
  });
  await t.test("not when main ran it itself, and it failed", async () => {
    const { commit, push, queue, land } = landing(), first = commit(tree), second = commit(app);
    await queue(first, test);
    await land(first, { plan: only("deploy") });
    await queue(second, { plan: only("deploy") });
    await land(second, { ...test, fails: "check-a" });
    assert.deepEqual(await push("feature", commit(tree), test), ["check-a"]);
  });
});

// After an update, main's own record of a check is of the older version: the queue has run it since.
test("a new branch goes by the newest result on main's line, main's own or the queue's", async t => {
  type Options = NonNullable<Parameters<ReturnType<typeof landing>["push"]>[2]>;
  const now: Options = { version: "1.2.4", secrets: [] }, app = (n: number, readme = "1") => ({ "app.txt": `${n}`, "readme.txt": readme });
  /** Main ran both checks itself before the update; then the queue lands each of `files`, and main runs nothing. */
  const updated = async (files: ReadonlyArray<Readonly<Record<string, string>>>, options: Options = now) => {
    const host = landing(), before = host.commit(app(1));
    await host.queue(before, { secrets: [] });
    await host.land(before, { secrets: [] });
    const commits: string[] = [];
    for (const each of files) { const revision = host.commit(each); commits.unshift(revision); await host.queue(revision, options); host.landed.unshift(revision); }
    return { ...host, commits };
  };
  await t.test("the queue's pass since the update, for the landed commit itself, an empty one and a file the checks never read", async () => {
    const { commit, push, commits } = await updated([app(2), app(3), app(3, "2"), app(4)]);
    assert.deepEqual(await push("same", commits[0]!, now), []);
    assert.deepEqual(await push("empty", commit(app(4)), now), []);
    assert.deepEqual(await push("readme", commit(app(4, "9")), now), []);
    assert.deepEqual(await push("source", commit(app(5)), now), both);
    assert.deepEqual(await push("older", commit(app(3)), now), both, "the same files as an older landing's: another ran since");
  });
  await t.test("the run behind a pass that the last landing only took over", async () => {
    const { commit, push } = await updated([app(2), app(2, "2")]);
    assert.deepEqual(await push("feature", commit(app(2, "9")), now), []);
  });
  await t.test("the queue's newer pass too, where main's own of the same version read another file since", async () => {
    const { commit, push } = await updated([app(2)], { secrets: [] });
    assert.deepEqual(await push("feature", commit(app(2, "9")), { secrets: [] }), []);
  });
  await t.test("not when main's newest result is a failure, and the queue's older one a pass", async () => {
    const { commit, push, queue, land } = await updated([app(2)]), next = commit(app(2, "2"));
    await queue(next, { ...now, plan: () => JSON.stringify({ plan: plannedSteps([{ id: "deploy", target: "deploy", dependencies: [], after: [] }]) }) });
    await land(next, { ...now, force: true, fails: "check-a" });
    assert.deepEqual(await push("feature", commit(app(2, "9")), now), ["check-a"], "check-b passed there");
  });
  await t.test("not when main ran the same commit itself after the queue, and it failed", async () => {
    const { commit, push, land, landed, commits } = await updated([app(2)]);
    landed.shift();
    await land(commits[0]!, { ...now, force: true, fails: "check-a" });
    assert.deepEqual(await push("feature", commit(app(2, "9")), now), ["check-a"], "check-b passed there");
  });
  await t.test("not when main failed, and the queue since only took over its own older pass", async () => {
    const { commit, push, queue, land, landed } = await updated([app(2)]), second = commit(app(2, "2")), third = commit(app(2, "3"));
    await queue(second, { ...now, plan: () => JSON.stringify({ plan: plannedSteps([{ id: "deploy", target: "deploy", dependencies: [], after: [] }]) }) });
    await land(second, { ...now, force: true, fails: "check-a" });
    assert.deepEqual(await queue(third, now), [], "from the first landing's");
    landed.unshift(third);
    assert.deepEqual(await push("feature", commit(app(2, "9")), now), ["check-a"], "check-b passed on main");
  });
  await t.test("not when main's newest result is another version's: the queue's is older, though this version's", async () => {
    const { commit, push, queue, land } = await updated([app(2)]), next = commit(app(2, "2")), later: Options = { ...now, version: "1.2.5" };
    await queue(next, { ...later, plan: () => JSON.stringify({ plan: plannedSteps([{ id: "deploy", target: "deploy", dependencies: [], after: [] }]) }) });
    await land(next, { ...later, force: true, fails: "check-a" });
    assert.deepEqual(await push("feature", commit(app(2, "9")), now), both);
  });
  await t.test("not when someone ran main's check by hand since: which is newer isn't certain", async () => {
    const { commit, push, byHand, commits } = await updated([app(2)]);
    await byHand("main", commits[0]!, { ...now, force: true, fails: "check-a" });
    assert.deepEqual(await push("feature", commit(app(2, "9")), now), both);
  });
  await t.test("not the queue's pass of another version", async () => {
    const { commit, push } = await updated([app(2)]);
    assert.deepEqual(await push("feature", commit(app(2)), { ...now, version: "1.2.5" }), both);
  });
});

test("the merge queue takes a pass of the push's first run, or of its rerun", async t => {
  await t.test("the rerun's", async () => {
    const { commit, push, queue } = landing(), revision = commit(tree);
    await push("feature", revision, { fails: "check-a" });
    assert.equal((await push("feature", revision))[0], "check-a");
    assert.deepEqual(await queue(revision), ["check-b"]);
  });
  await t.test("the first run's, after a rerun", async () => {
    const { commit, push, queue } = landing(), revision = commit(tree);
    await push("feature", revision, { fails: "check-b" });
    assert.deepEqual(await push("feature", revision), ["check-b"]);
    assert.deepEqual(await queue(revision), ["check-b"]);
  });
});

test("what waits for an approval runs in the queue once a person said yes, though it passed on the branch without a secret", async () => {
  const step = (id: string): any => CI.step(id, function* (): any { yield* (yield* CI.workspace).exec(id); });
  const lint = step("lint"), pack = step("pack"), ship = step("ship"), approve: any = CI.step("approve", function* (): any { yield* CI.approval({ title: "Ship?" }); });
  // `ship` waits for the approval only through `pack`, and `release` asks through a step it uses.
  const release: any = CI.step("release", function* (): any { yield* approve; yield* (yield* CI.workspace).exec("release"); });
  const planned = async (module: Record<string, unknown>) => JSON.stringify(await planProgram(module, [], process.cwd()));
  for (const [plan, behind] of [
    [await planned({ lint, approve, pack, ship, default: CI.workflow("ci", function* (): any { yield* lint; yield* approve; yield* pack; yield* ship; }) }), ["approve", "pack", "ship"]],
    [await planned({ lint, approve, release, default: CI.workflow("ci", function* (): any { yield* lint; yield* release; }) }), ["release"]],
  ] as const) {
    const { commit, push, queue } = landing(), revision = commit(tree);
    assert.deepEqual(await push("feature", revision, { plan: () => plan }), ["lint", ...behind].sort());
    assert.deepEqual(await queue(revision, { plan: () => plan }), behind);
  }
});

// Only the failure of `lint` says that someone is asked: the first plan has no approval.
test("what waits for an approval that only a failure asks for runs in the queue too", async () => {
  const step = (id: string): any => CI.step(id, function* (): any { yield* (yield* CI.workspace).exec(id); });
  const lint = step("lint"), pack = step("pack"), ship = step("ship"), approve: any = CI.step("approve", function* (): any { yield* CI.approval({ title: "Ship?" }); });
  const module = { lint, approve, pack, ship, default: CI.workflow("ci", function* (): any { yield* pack; yield* lint.pipe(Effect.catch(() => approve)); yield* ship; }) };
  const [first, after] = await Promise.all([[], [{ id: "lint", own: true }]].map(async failed => JSON.stringify(await planProgram(module, [], process.cwd(), undefined, failed))));
  assert.ok(!splitPlan(JSON.parse(first!)) || !JSON.stringify(splitPlan(JSON.parse(first!))).includes('"approval":true'));
  const { commit, push, queue } = landing(), revision = commit(tree), options = { fails: "lint", plan: (container: string) => container.includes("after") ? after! : first! };
  assert.deepEqual(await push("feature", revision, options), ["approve", "lint", "pack", "ship"]);
  assert.deepEqual(await queue(revision, options), ["approve", "lint", "ship"]);
});

test("the merge queue runs a check itself when the branch's pass may not be of the same thing", async t => {
  type Options = Parameters<ReturnType<typeof landing>["push"]>[2];
  for (const [name, onBranch, inQueue] of [
    ["it failed on the branch", { fails: "check-a" }, {}],
    ["another image or CLI", {}, { version: "1.2.4" }],
    ["it read which event it runs for", { names: ["EFFECT_CI_EVENT"] }, { names: ["EFFECT_CI_EVENT"] }],
    ["it read which branch it is on", { names: ["GITHUB_REF"] }, { names: ["GITHUB_REF"] }],
    ["what it read isn't known", { traced: false }, {}],
    ["it asks for an approval", { asks: true }, { asks: true }],
    ["a CI.always step", { always: true }, { always: true }],
    ["the queue's run is forced", {}, { force: true }],
    ["a secret only on the branch", { secrets: ["TOKEN"] }, { secrets: [] }],
  ] as ReadonlyArray<readonly [string, Options, Options]>) await t.test(name, async () => {
    const { commit, push, queue } = landing(), revision = commit(tree);
    await push("feature", revision, onBranch);
    const ran = await queue(revision, inQueue);
    assert.deepEqual(ran, name === "a secret only on the branch" ? ["check-b"] : both);
  });
  await t.test("it read which commit it is on: the same one", async () => {
    const { commit, push, queue } = landing(), revision = commit(tree), names = ["EFFECT_CI_REVISION"];
    await push("feature", revision, { names });
    assert.deepEqual(await queue(revision, { names }), ["check-b"]);
  });
  await t.test("its pass is an older commit's of the branch: only the check with a secret", async () => {
    const { commit, push, queue } = landing(), revision = commit({ ...tree, "readme.txt": "2" });
    await push("feature", commit(tree));
    assert.deepEqual(await push("feature", revision), []);
    assert.deepEqual(await queue(revision), ["check-b"], "nothing it read changed since");
  });
  await t.test("its pass is main's", async () => {
    const { commit, push, queue, land } = landing(), first = commit(tree), newer = commit({ ...tree, "app.txt": "2" }), revision = commit({ ...tree, "readme.txt": "2" });
    await queue(first);
    await land(first);
    assert.deepEqual(await push("feature", revision), ["check-b"], "the branch took main's");
    await queue(newer);
    await land(newer);
    assert.deepEqual(await queue(revision), both, "check-a never ran on this commit");
  });
  await t.test("the commit was rebased", async () => {
    const { commit, push, queue } = landing();
    await push("feature", commit(tree));
    assert.deepEqual(await queue(commit({ ...tree, "readme.txt": "main moved" })), both);
  });
  await t.test("the run was started by hand", async () => {
    const never = landing(), revision = never.commit(tree);
    assert.deepEqual(await never.byHand("feature", revision), both);
    assert.deepEqual(await never.queue(revision), both, "no push of it ran");
    const failed = landing(), same = failed.commit(tree);
    await failed.push("feature", same, { fails: "check-a" });
    assert.deepEqual(await failed.byHand("feature", same, { force: true }), both);
    assert.deepEqual(await failed.queue(same), both, "its push failed; only the run by hand passed");
  });
  await t.test("the branch's newest attempt failed", async () => {
    const { commit, push, queue } = landing(), revision = commit(tree);
    await push("feature", revision);
    await push("feature", commit({ ...tree, "app.txt": "2" }), { fails: "check-a" });
    assert.deepEqual(await queue(revision), both);
  });
});

test("a check named after something every object has runs, and passes, like any other", async () => {
  const names = ["constructor", "toString"], ran: string[] = [];
  const { failure, output } = await run({ repository: "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git", revision: "a".repeat(40), ref: "refs/heads/main" }, {
    plan: () => JSON.stringify({ plan: plannedSteps(names.map(id => ({ id, target: id, dependencies: [], after: [] }))) }),
    environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme" }, onLaunch: async ({ stepId, command }) => { if (command.includes("# effect-ci run")) ran.push(stepId); },
  }, "names");
  assert.equal(failure, undefined, String(failure));
  assert.deepEqual(ran.sort(), names);
  assert.equal(commitChecks("run", { status: "complete", output }).status, "passed");
});

test("a no undoes the deploy before it, unless a newer commit landed while it waited", async () => {
  for (const newer of [false, true]) {
    const { commit, land, landed } = landing(), revision = commit({ "app.txt": "1" }), later = commit({ "app.txt": "2" });
    const ran = await land(revision, { asks: true, no: () => { if (newer) landed.unshift(later); } });
    // Both checks shipped and asked.
    assert.deepEqual(ran, newer ? [] : ["undo", "undo"]);
  }
});

// GitHub holds the merge button: the PR's job pushes GitHub's test merge commit to gh/pr-<n> (again on every update,
// with --force), then main's push brings GitHub's own merge commit or a squash: a new commit with the same files.
test("main's push after a GitHub merge takes what the pull request's last push passed", async t => {
  const none = { secrets: [] }, readme = { ...tree, "readme.txt": "2" }, first = { ...tree, "app.txt": "first" };
  await t.test("no check starts", async () => {
    const { commit, push, queue, land, slots } = landing();
    assert.deepEqual(await push("gh/pr-1", commit(first), none), both, "the PR's first version");
    assert.deepEqual(await push("gh/pr-1", commit(tree), none), both, "its update, other files");
    assert.deepEqual(slots(), [...both, ...both].sort());
    const merged = commit(tree);
    assert.deepEqual(await queue(merged, none), [], "the merge commit or the squash");
    assert.deepEqual(await land(merged, none), []);
    assert.deepEqual(slots(), [], "so main's place in front of the branches keeps no Container from them");
  });
  await t.test("main moved after the PR's last check: they run", async () => {
    const { commit, push, queue } = landing();
    await push("gh/pr-1", commit(tree), none);
    assert.deepEqual(await queue(commit(first), none), both);
  });
});

test("a pass counts whether the project's dependencies came from its image or an install, when both are the same", async t => {
  const installs = { "package.json": JSON.stringify({ name: "app", engines: { node: "24" } }), "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n" };
  const files = { ...tree, ...installs }, none = { secrets: [] };
  const project = () => {
    const state: NonNullable<Parameters<typeof landing>[0]> = {}, host = landing(state);
    return { ...host, /** The host built the image `revision` needs. */ ready: async (revision: string) => {
      const dependencies = await dependencyKey(await host.artifacts.get("app") as unknown as DependencySource, revision, "1.2.3");
      assert.ok("key" in dependencies, JSON.stringify(dependencies));
      state.image = { key: dependencies.key, ref: "registry/app@sha256:1", name: "dependencies-1" };
    }, gone: () => { delete state.image; } };
  };
  await t.test("the image becomes ready, then only the README changes: nothing runs", async () => {
    const { commit, push, queue, land, ready } = project(), first = commit(files), readme = commit({ ...files, "readme.txt": "2" });
    assert.deepEqual(await queue(first, none), both);
    assert.deepEqual(await land(first, none), []);
    await ready(first);
    assert.deepEqual(await push("feature", readme, none), []);
    assert.deepEqual(await queue(readme, none), []);
    assert.deepEqual(await land(readme, none), []);
  });
  await t.test("a new lockfile lands, its image becomes ready, then only the README changes: nothing runs", async () => {
    const { commit, push, queue, land, ready } = project(), first = commit(files);
    await ready(first);
    await queue(first, none);
    await land(first, none);
    const next = { ...files, "pnpm-lock.yaml": `${installs["pnpm-lock.yaml"]}# new\n` }, locked = commit(next), readme = commit({ ...next, "readme.txt": "2" });
    assert.deepEqual(await queue(locked, none), both, "it installs something else");
    assert.deepEqual(await land(locked, none), []);
    await ready(locked);
    assert.deepEqual(await push("feature", readme, none), []);
    assert.deepEqual(await queue(readme, none), []);
    assert.deepEqual(await land(readme, none), []);
  });
  await t.test("a deploy counts by the same rules as before: an image alone is no reason to ship again", async () => {
    const { commit, queue, land, ready } = project(), first = commit(files), secret = { secrets: ["TOKEN"] };
    assert.deepEqual(await queue(first, secret), both);
    await land(first, secret);
    await ready(first);
    const readme = commit({ ...files, "readme.txt": "2" }), app = commit({ ...files, "app.txt": "2" });
    assert.deepEqual(await queue(readme, secret), []);
    assert.deepEqual(await land(readme, secret), []);
    assert.deepEqual(await queue(app, secret), both, "what it read changed");
  });
  await t.test("the queue installs, and main starts from the image", async () => {
    const { commit, queue, land, ready } = project(), first = commit(files);
    assert.deepEqual(await queue(first, none), both);
    await ready(first);
    assert.deepEqual(await land(first, none), []);
  });
  await t.test("passed in the image, then the next run installs", async () => {
    const { commit, queue, land, ready, gone } = project(), first = commit(files), readme = commit({ ...files, "readme.txt": "2" });
    await ready(first);
    assert.deepEqual(await queue(first, none), both);
    await land(first, none);
    gone();
    assert.deepEqual(await queue(readme, none), []);
  });
  for (const [name, change] of Object.entries({
    "the lockfile": { "pnpm-lock.yaml": `${installs["pnpm-lock.yaml"]}# changed\n` },
    ".node-version": { ".node-version": "26" },
    "devEngines": { "package.json": JSON.stringify({ name: "app", engines: { node: "24" }, devEngines: { runtime: { name: "node", version: "26" } } }) },
    "engines": { "package.json": JSON.stringify({ name: "app", engines: { node: "26" } }) },
    "to one with no key": { "yarn.lock": "" },
  })) for (const image of [true, false]) await t.test(`${name} changes, ${image ? "passed in the image" : "passed after an install"}: both run`, async () => {
    // Its checks never say they read the file: only the key can tell.
    const { commit, queue, land, ready } = project(), first = commit(files);
    if (image) await ready(first);
    assert.deepEqual(await queue(first, none), both);
    await land(first, none);
    assert.deepEqual(await queue(commit({ ...files, ...change }), none), both);
  });
  await t.test("a check that runs again says which input changed, never that the image did", async () => {
    const { commit, queue, land, ready, because, said } = project(), first = commit(files), run = async (change: object, options: object = {}) => {
      const next = commit({ ...files, ...change });
      assert.deepEqual(await queue(next, { ...none, ...options }), both);
      const { "check-a": a, "check-b": b } = await because(next);
      assert.deepEqual(a, b);
      assert.deepEqual(said(), { "check-a": a, "check-b": b }, "what a push and ci profile show");
      return a;
    };
    await queue(first, none);
    await land(first, none);
    assert.deepEqual(await because(first), { "check-a": { reason: "first-run" }, "check-b": { reason: "first-run" } }, "nothing ran before it");
    await ready(first);
    const unread = commit({ ...files, "readme.txt": "unread" });
    assert.deepEqual(await queue(unread, none), []);
    assert.deepEqual(await because(unread), {}, "nothing ran, so there is no reason why");
    assert.deepEqual(await run({ "pnpm-lock.yaml": `${installs["pnpm-lock.yaml"]}# changed\n` }), { reason: "inputs-changed", files: ["pnpm-lock.yaml"] });
    const scripts = { "package.json": JSON.stringify({ name: "app", engines: { node: "24" }, scripts: { test: "true" } }) };
    assert.deepEqual(await run({ ".node-version": "26", ...scripts }), { reason: "inputs-changed", files: [".node-version", "package.json"] }, "an install reads package.json whole");
    assert.deepEqual(await run({ "package.json": JSON.stringify({ name: "app", engines: { node: "26" } }) }), { reason: "inputs-changed", files: ["package.json"] });
    assert.deepEqual(await run({ "yarn.lock": "" }), { reason: "inputs-changed", files: ["yarn.lock"] });
    const { "pnpm-lock.yaml": _, ...unlocked } = files, keyless = commit(unlocked);
    assert.deepEqual(await queue(keyless, none), both);
    assert.equal((await because(keyless))["check-a"], undefined, "no key: as when the host can't read it in time");
    assert.deepEqual(said()["check-a"], { reason: "no-earlier-pass" }, "a push says what is true all the same");
    assert.deepEqual(await run({ "app.txt": "2" }), { reason: "inputs-changed", files: ["app.txt"] });
    assert.deepEqual(await run({}, { version: "1.2.4" }), { reason: "setting-changed", name: "effect-ci", from: "1.2.3", to: "1.2.4" });
    assert.deepEqual(await run({ "readme.txt": "2" }, { force: true }), { reason: "forced" });
    assert.deepEqual(await run({ "readme.txt": "3" }, { always: true }), { reason: "always" });
  });
  await t.test("another CLI, --force, and CI.always run", async () => {
    const { commit, queue, land, ready } = project(), first = commit(files), next = () => commit({ ...files, "readme.txt": "2" });
    await queue(first, none);
    await land(first, none);
    await ready(first);
    assert.deepEqual(await queue(next(), { ...none, version: "1.2.4" }), both);
    assert.deepEqual(await queue(next(), { ...none, force: true }), both);
    assert.deepEqual(await queue(next(), { ...none, always: true }), both);
  });
});

test("an approval given in a run that installed counts in one from the image with the same dependencies, never with others", async () => {
  const lock = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n", project = { ...files, "package.json": '{"name":"app"}', "pnpm-lock.yaml": lock };
  const push = approvals();
  assert.equal(await push(project, { dependencies: "install" }), ran);
  assert.equal(await push({ ...project, "readme.txt": "2" }, { dependencies: "image" }), again);
  assert.equal(await push({ ...project, "readme.txt": "3" }, { dependencies: "install" }), again);
  assert.equal(await push({ ...project, "pnpm-lock.yaml": `${lock}# changed\n` }, { dependencies: "image" }), ran);
  assert.equal(await push({ ...project, "pnpm-lock.yaml": `${lock}# changed\n`, "package.json": '{"name":"app","engines":{"node":"26"}}' }, { dependencies: "install" }), ran);
});

/** A project with this ci.ts, as a host has it: the real CLI plans it for each event, and runs each check, which says what of the event it used. */
const realProject = (t: TestContext, workflow: string, steps?: string) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-real-")), cli = fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".agents"));
  writeFileSync(join(root, "package.json"), '{"name":"real","private":true,"type":"module"}');
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from "effect-ci"\n${workflow}`);
  if (steps) writeFileSync(join(root, ".agents/ci.steps.ts"), `import * as CI from "effect-ci"\n${steps}`);
  const ci = (args: ReadonlyArray<string>, env: object) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: root, EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOSTED_APPROVALS: "1", ...env } as unknown as NodeJS.ProcessEnv });
    assert.equal(status, 0, stdout + stderr);
    return stdout;
  };
  const plans = new Map<string, any>(), { commit, push, queue, land } = landing(), told = join(root, "told.json"), said: string[] = [];
  const on = (event: string, ref: string) => {
    const at = `${event} ${ref}`, plan = plans.get(at) ?? plans.set(at, JSON.parse(ci(["plan", "--format=json"], { EFFECT_CI_FAILED_CHECKS: "[]", EFFECT_CI_EVENT: event, GITHUB_REF: ref }))).get(at)!;
    return { secrets: [], plan: () => JSON.stringify({ plan }), names: (check: string, given: Readonly<Record<string, string>>) => {
      const { target, loaded } = plan.plan.nodes.find(({ id }: { readonly id: string }) => id === check);
      said.push(...ci(["run", ...(target ? [target] : [`--step=${check}`, ...(loaded ? ["--loaded"] : [])]), "--format=text"], { ...given, EFFECT_CI_IMAGE: "", EFFECT_CI_HOST_CHECK: "1", EFFECT_CI_HOST_VARIABLES: told }).match(/target=\w+$/gm) ?? []);
      return JSON.parse(readFileSync(told, "utf8"));
    } };
  };
  return { commit, /** What the checks printed since the last time. */ said: () => [...new Set(said.splice(0))],
    push: (branch: string, revision: string) => push(branch, revision, on("push", `refs/heads/${branch}`)),
    queue: (revision: string) => queue(revision, on("merge_group", `refs/effect-ci/queue/main/${revision}`)),
    land: (revision: string) => land(revision, on("push", "refs/heads/main")) };
};

// A step needs no export for this: what the handler reads to choose the steps is the plan's.
const makes = 'const step = (id: string) => CI.step(id, function* () { yield* (yield* CI.workspace).exec("echo " + id) })\n', named = 'const lint = step("lint"), test = step("test"), build = step("build")\n';
const deploys = `const deploy = CI.step("deploy", function* () { yield* build; yield* (yield* CI.workspace).exec("echo deploy") })
const checks = CI.all([lint, test, build])\n`, onMain = 'export default CI.on({ MergeQueue: checks, Push: ({ branch }) => (branch === "main" ? deploy : checks) })\n';
for (const [how, workflow, steps] of [
  ["without an export", makes + named + deploys + onMain],
  ["with one", `${makes}export ${named}${deploys}${onMain}`],
  ["imported from ci.steps.ts", `import { lint, test, build } from "./ci.steps.ts"\n${deploys}${onMain}`, `${makes}export ${named}`],
  ["imported and exported again", `import { lint, test, build } from "./ci.steps.ts"\nexport { lint, test, build }\n${deploys}${onMain}`, `${makes}export ${named}`],
  ["chosen by a helper", `${makes}${named}${deploys}const isMain = (branch: string) => /^(main|release\\/.*)$/.test(branch)
function stepsFor(branch: string) { return isMain(branch) ? deploy : checks }
export default CI.on({ MergeQueue: checks, Push: function* ({ branch }) { yield* stepsFor(branch) } })\n`],
] as ReadonlyArray<readonly [string, string, string?]>) test(`a green branch lands and no check runs again: steps ${how}`, async t => {
  const { commit, push, queue, land } = realProject(t, workflow, steps), all = ["build", "lint", "test"], squash = commit({ ...tree, "app.txt": "2" });
  const first = commit(tree);
  assert.deepEqual(await queue(first), all);
  assert.deepEqual(await land(first), ["deploy"]);
  assert.deepEqual(await push("feature", commit({ ...tree, "app.txt": "2" })), all);
  assert.deepEqual(await queue(squash), []);
  assert.deepEqual(await land(squash), ["deploy"]);
});

// A Container's size is no input: what passed in one counts in another. Any other layer is.
const layered = (each: string) => `import * as Effect from "effect/Effect"\nimport * as Layer from "effect/Layer"\nimport * as Context from "effect/Context"
const Target = Context.Reference("t", { defaultValue: () => "none" }), size = Effect.provide(CI.container({ memory: "8 GiB" }))
const build = CI.step("build", function* () { yield* (yield* CI.workspace).exec("echo " + (yield* Target)) })\n${each}\n`;
for (const [how, each, again] of [
  ["around a step", "export default CI.on({ Push: () => build.pipe(size), MergeQueue: () => build.pipe(size) })", false],
  ["around an exported step", "export const sized = build.pipe(size)\nexport default CI.on({ Push: () => sized, MergeQueue: () => sized })", false],
  ["around a group", "export default CI.on({ Push: () => CI.all([build]).pipe(size), MergeQueue: () => CI.all([build]).pipe(size) })", false],
  ["in the queue only", "export default CI.on({ Push: () => build, MergeQueue: () => build.pipe(size) })", false],
  ["beside a layer the step uses", "const live = Effect.provide(Layer.succeed(Target, 'live'))\nexport default CI.on({ Push: () => build.pipe(size, live), MergeQueue: () => build.pipe(size, live) })", true],
] as const) test(`a Container's size ${how}: the queue ${again ? "runs the check, for the layer" : "and main take the branch's pass"}`, async t => {
  const { commit, push, queue, land } = realProject(t, layered(each)), landed = commit(tree);
  assert.deepEqual(await push("feature", commit(tree)), ["build"]);
  assert.deepEqual(await queue(landed), again ? ["build"] : []);
  if (!again) assert.deepEqual(await land(landed), []);
});

test("what the handler hands to a step counts: the queue runs it again, with its own value", async t => {
  const { commit, push, queue, said } = realProject(t, `let target = "none"
const choose = (branch: string) => { target = branch }
const build = CI.step("build", function* () { yield* (yield* CI.workspace).exec("echo target=" + target) })
export default CI.on({ MergeQueue: build, Push: function* ({ branch }) { choose(branch); yield* build } })\n`);
  assert.deepEqual([await push("feature", commit(tree)), said()], [["build"], ["target=feature"]]);
  assert.deepEqual([await queue(commit(tree)), said()], [["build"], ["target=none"]]);
});

// Reads or changes `handedValues` can't see. The workflow's code doesn't run beside the step, so none reaches it uncounted.
const steps = (value: string) => `const build = CI.step("build", function* () { yield* (yield* CI.workspace).exec("echo target=" + ${value}) })\n`;
for (const [how, workflow, pushed = "none", queued] of [
  ["it remembers what it read", `let where: string | undefined
const target = function* () { return where ??= (yield* CI.WorkflowEvent)._tag as string }
${steps("(yield* target())")}export default CI.on({ MergeQueue: build, Push: function* () { yield* build } })\n`, "Push", "MergeQueue"],
  ["a shallow copy", `const config = { env: { target: "none" } }
${steps("config.env.target")}export default CI.on({ MergeQueue: build, Push: function* ({ branch }) { const own = { ...config }; own.env.target = branch; yield* build } })\n`],
  ["another name for Object.assign", `const config = { target: "none" }
${steps("config.target")}export default CI.on({ MergeQueue: build, Push: function* ({ branch }) { const { assign } = Object; assign(config, { target: branch }); yield* build } })\n`],
  ["a loop's variable", `let target = "none"
${steps("target")}export default CI.on({ MergeQueue: build, Push: function* ({ branch }) { for (target of [branch]) yield* build } })\n`],
] as ReadonlyArray<readonly [string, string, string?, string?]>) test(`a step gets the same for every event, or runs again: ${how}`, async t => {
  const { commit, push, queue, said } = realProject(t, workflow);
  assert.deepEqual([await push("feature", commit(tree)), said()], [["build"], [`target=${pushed}`]]);
  assert.deepEqual([await queue(commit(tree)), said()], queued ? [["build"], [`target=${queued}`]] : [[], []]);
});

test("a step beside one that the handler gives a rollback is reused", async t => {
  const { commit, push, queue } = realProject(t, `${makes}${named}const undo = step("undo")
export default CI.on({ MergeQueue: CI.all([lint, build]), Push: function* ({ branch }) { yield* lint; yield* build.pipe(CI.rollback(undo)) } })\n`);
  await push("feature", commit(tree));
  assert.deepEqual((await queue(commit(tree))).filter(id => id === "lint"), []);
});
