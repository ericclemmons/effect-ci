// A changed push reruns only what changed, in the merge queue too: the host's real run
// (EffectCIWorkflow) of each candidate, with each check's real supersession in its Container.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { BranchState, runSuperseded } from "../../../packages/cloudflare/src/branch-supersede.ts";
import * as CIInternal from "@effect-ci/ci/internal";
import { forcedRun, landedRunId } from "./artifacts-push.ts";
import { commitChecks } from "./commit-checks.ts";
import { run } from "./standalone-run.test-support.ts";

type Entry = { readonly name: string; readonly type: string; readonly mode: string; readonly hash: string };
const sha = (text: string) => createHash("sha1").update(text).digest("hex");

/** An Artifacts repository: each commit is its files. */
const repository = () => {
  const commits = new Map<string, string>(), trees = new Map<string, Entry[]>();
  const tree = (files: Readonly<Record<string, string>>): string => {
    const names = [...new Set(Object.keys(files).map(path => path.split("/")[0]!))].sort();
    const entries = names.map((name): Entry => name in files ? { name, type: "blob", mode: "100644", hash: sha(files[name]!) }
      : { name, type: "tree", mode: "040000", hash: tree(Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith(`${name}/`)).map(([path, text]) => [path.slice(name.length + 1), text]))) });
    const hash = sha(JSON.stringify(entries));
    trees.set(hash, entries);
    return hash;
  };
  return {
    commit: (files: Readonly<Record<string, string>>) => { const hash = tree(files), id = sha(`${commits.size} ${hash}`); commits.set(id, hash); return id; },
    artifacts: { get: async () => ({ info: async () => ({ defaultBranch: "main" }), log: async () => [],
      readCommit: async (id: string) => commits.has(id) ? { treeHash: commits.get(id) } : null, readTree: async (hash: string) => trees.get(hash) ?? null,
      createToken: async () => ({ plaintext: "read" }), revokeToken: async () => true, [Symbol.dispose]() {} }) } as unknown as Artifacts,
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
  const plan = JSON.stringify({ plan: { plan: { nodes: [{ id: "ship", dependencies: [], after: [], secrets: ["TOKEN", "CLOUDFLARE_API_TOKEN"] },
    ...behind.map((id, index) => ({ id, dependencies: [], after: [behind[index - 1] ?? "ship"], ...(id.startsWith("nightly") ? { condition: { _tag: "event", oneOf: ["Schedule"] } } : {}) }))] } }, targets: Object.fromEntries(["ship", ...behind].map(id => [id, id])) });
  let runs = 0, revision = "";
  /** The run of `files`: how often a person was asked, and how often it shipped. */
  return async (files: Readonly<Record<string, string>>, { title = "Ship it?", answer = "approved" as "approved" | "rejected" | "timeout", lands = true, late = false, asks = true, exits = 0,
    ends = "passes" as "passes" | "fails" | "stops", ref = "refs/heads/main", queue = false, rerun = false, version = "1.2.3", token = "one", rotated = "", account = "0".repeat(32), signing = receiptKey, force = false, schedule = undefined as object | undefined } = {}) => {
    if (!rerun) revision = commit(files);
    let asked = 0, shipped = 0;
    const did: string[] = [];
    if (lands && !rerun) landed.splice(late ? 1 : 0, 0, revision);
    const { failure, output } = await run({ repository: url, revision, ...(queue ? { ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } } : { ref }), ...(force ? { force } : {}), ...(schedule ? { schedule } : {}) }, {
      plan: () => plan, objectEnvironment: rotated ? { EFFECT_CI_SECRET_TOKEN: rotated } : {},
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, EFFECT_CI_CLI_VERSION: version, EFFECT_CI_SECRET_TOKEN: token, EFFECT_CI_DEPLOY_ACCOUNT_ID: account, CLOUDFLARE_DEPLOY_TOKEN: "minted",
        ...(signing ? { EFFECT_CI_RECEIPT_KEY: signing } : {}) },
      store: { landed: async (_repo: string, name: string, commit: string) => name === "main" && landed.includes(commit), landings: async () => landed, forRepository: async () => [] },
      object: (name, id) => name === "Branch" ? branch(id) : undefined,
      onApproval: () => { asked++; if (answer === "timeout") throw Error("Timed out waiting for the event"); return answer; },
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        if (behind.includes(stepId)) return runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
          execute: async () => { did.push(stepId); return { exitCode: 0, stdout: "", stderr: "" }; },
          readFile: async (path: string) => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/${stepId}.txt`], readDirs: [], writes: [] }) });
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
test("an approval in a step of its own is asked for every commit, whatever comes behind it", async t => {
  const main = async (behind: ReadonlyArray<string>) => { const push = approvals([], [], behind); await push({ ...files, "deploy.txt": "1" }); return push; };
  const next = { ...files, "deploy.txt": "2" }, asked = "passed: asked 1, ran deploy";
  assert.equal(await (await main(["deploy"]))(next), asked);
  assert.equal(await (await main(["build", "deploy"]))(next), asked);
  await t.test("not again for the same commit", async () => {
    const push = await main(["deploy"]);
    assert.equal(await push(next), asked);
    assert.equal(await push(next, { rerun: true }), "passed: asked 0, ran nothing");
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
      plan: () => JSON.stringify({ plan: { plan: { nodes: nodes.map(node => ({ ...node, ...(always ? { always } : {}) })) } }, targets: { checkA: "check-a", checkB: "check-b" } }),
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, EFFECT_CI_SECRET_TOKEN: "one", EFFECT_CI_CLI_VERSION: version },
      store: { landed: async (_repo: string, branch: string, commit: string) => branch === "main" && landed.includes(commit), landings: async () => landed, forRepository: async () => [] },
      object: (kind, id) => kind === "Branch" ? branch(id) : undefined, onApproval: () => "approved",
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
        if (!supersede) return;
        const asking = asks && !command.includes(CIInternal.approvedRequestPrefix), exitCode = asking ? 4 : fails ? 1 : 0;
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

test("a check named after something every object has runs, and passes, like any other", async () => {
  const names = ["constructor", "toString"], ran: string[] = [];
  const { failure, output } = await run({ repository: "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git", revision: "a".repeat(40), ref: "refs/heads/main" }, {
    plan: () => JSON.stringify({ plan: { plan: { nodes: names.map(id => ({ id, dependencies: [], after: [] })) } }, targets: Object.fromEntries(names.map(id => [id, id])) }),
    environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme" }, onLaunch: async ({ stepId, command }) => { if (command.includes("# effect-ci run")) ran.push(stepId); },
  }, "names");
  assert.equal(failure, undefined, String(failure));
  assert.deepEqual(ran.sort(), names);
  assert.equal(commitChecks("run", { status: "complete", output }).status, "passed");
});
