// A push that changes nothing its checks read starts no run: the host's real runs (EffectCIWorkflow) of a
// branch's commits, and its real answer to the next one (standalone-worker.ts `answered`).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BranchState, runSuperseded } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { traceBinary } from "@effect-ci/ci/trace";
import * as CIInternal from "@effect-ci/ci/internal";
import { nameDownloadableRelease } from "../../../scripts/downloadable-release.ts";
import { plannedSteps } from "./plan.test-support.ts";
import { answer, run, type Platform } from "./standalone-run.test-support.ts";

type Files = Readonly<Record<string, string | null>>;
/** A real repository, read as the host reads Artifacts. */
const repository = (t: TestContext) => {
  // As deep as a Container's checkout below: pnpm links by relative path.
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-kept-plan-"))), origin = join(folder, "repository");
  mkdirSync(origin);
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  return {
    origin,
    commit: (files: Files = {}) => {
      for (const [path, text] of Object.entries(files)) if (text === null) rmSync(join(origin, path)); else { mkdirSync(dirname(join(origin, path)), { recursive: true }); writeFileSync(join(origin, path), text); }
      git("add", "-A"); git("commit", "-qm", "c", "--allow-empty");
      return git("rev-parse", "HEAD");
    },
    artifacts: { get: async () => ({ info: async () => ({ defaultBranch: "main" }), log: async () => [],
      readCommit: async (id: string) => ({ treeHash: git("rev-parse", `${id}^{tree}`), parents: [] }),
      readTree: async (hash: string) => git("ls-tree", hash).split("\n").filter(Boolean).map(line => { const [mode, type, hash, name] = line.split(/\s/); return { mode, type, hash, name }; }),
      readBlob: async (hash: string) => new Blob([execFileSync("git", ["cat-file", "blob", hash], { cwd: origin })]),
      createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) } as unknown as Artifacts,
  };
};
const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};

const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
/** One host: `push` is the checks a push ran, or "answered". */
const hostOf = (artifacts: Artifacts, more: object, platform: (revision: string) => Platform) => {
  const branches = new Map<string, BranchState>(), plans = new Map<string, unknown>();
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  let runs = 0;
  return async (revision: string, { token = "one", red = false }: { readonly token?: string; readonly red?: boolean } = {}) => {
    const host: Platform = {
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: token, hosts: ["api.example.com"] }), ...more },
      store: { keptPlan: async (repo: string, ref: string) => structuredClone(plans.get(`${repo}/${ref}`)), keepPlan: async (repo: string, ref: string, plan: unknown) => { plans.set(`${repo}/${ref}`, structuredClone(plan)); } },
      object: (name, id) => name === "Branch" ? branch(id) : undefined, tracesPlan: true, ...platform(revision),
    };
    const pushed = { repository: url, ref: "refs/heads/feature", revision };
    const earlier = await answer(pushed, host);
    if (earlier && "run" in earlier) return "answered";
    const { started, failure } = await run({ ...pushed, ...earlier }, host, `run-${++runs}`);
    assert.equal(!!failure, red, String(failure));
    return started.map(name => name.match(/:step=(.*)$/)?.[1] ?? "plan").sort();
  };
};
const superseded = (options: any, { stepId, command, root, cwd, supersede }: any, machine: object) => runSuperseded({ ...options, subscribe: async () => async () => {} },
  { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {}, ...machine as any });

/** `check-a` and `check-b` read their own folder, and check-a the variables `names`; ci.ts plans them, in the sandbox
 * or (`container`) in a Container, where the plan is traced. */
const host = (t: TestContext, { names = [], always = false, secret = false, container = false, optional = false, whole = false }: { readonly names?: ReadonlyArray<string>; readonly always?: boolean; readonly secret?: boolean; readonly container?: boolean; readonly optional?: boolean; readonly whole?: boolean } = {}) => {
  const { origin, commit, artifacts } = repository(t);
  const nodes = ["check-a", "check-b"].map(id => ({ id, target: id, dependencies: [], after: [], ...(secret && id === "check-a" ? { secrets: ["TOKEN"] } : {}), ...(always && id === "check-a" ? { always: true } : {}) }));
  const { plan } = plannedSteps(nodes);
  /** `optional`: the workflow passes without check-b. `whole`: it asks for other steps each time, so it runs whole. */
  const planOf = (checks: ReadonlyArray<object>) => JSON.stringify({ plan: { plan: { ...plan, next: { ...plan.next, ...(whole ? { varies: true } : {}), checks } } } });
  const planned = planOf(plan.next.checks.map(check => ({ ...check, ...(optional && check.id === "check-b" ? { recovers: "own" } : {}) }))), after = planOf(plan.next.checks.slice(0, 1));
  const LOADER = { load: () => ({ getEntrypoint: () => ({ plan: async (...[, , , , , failed]: ReadonlyArray<any>) => ({ needed: [], ...(container ? { refusals: ["asks for something it can't have"] } : { refusals: [], planned: failed.length ? after : planned }) }) }) }) };
  return { commit, push: hostOf(artifacts, { LOADER }, (revision, wrote = { plan: "" }) => ({ plan: name => name.includes("plan after") ? after : wrote.plan, onLaunch: async (launch, options) => {
    const { stepId, root } = launch, plan = stepId === "project workflow";
    if (!launch.supersede) return;
    return superseded(options, launch, {
      // check-b fails on a commit that has b/red.txt.
      execute: async () => (plan && (wrote.plan = planned), { exitCode: stepId.startsWith("check-b") && spawnSync("git", ["cat-file", "-e", `${revision}:b/red.txt`], { cwd: origin }).status === 0 ? CIInternal.checkExit.own : 0, stdout: "", stderr: plan ? `planned ${createHash("sha256").update(planned).digest("hex")}\n` : "" }),
      readFile: async (path: string) => path.includes("variables-") ? JSON.stringify(stepId === "check-a" ? names : []) : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n"
        : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [plan ? `${root}/.agents/ci.ts` : `${root}/${stepId.at(-1)}/input.txt`], readDirs: [], writes: [] }) });
  } })) };
};
const cli = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
/** One of our examples, with no CI file: pushed to a host whose Containers run its real install and checks, traced. */
const pushes = async (t: TestContext, example: string, lock: string) => {
  const { origin, commit, artifacts } = repository(t), machines = new Map<string, string>(), { EFFECT_CI_TRACED: _, ...env } = process.env;
  cpSync(new URL(`../../../examples/${example}`, import.meta.url), origin, { recursive: true, filter: path => !/\/(node_modules|dist|\.agents|\.github)$/.test(path) });
  if (!existsSync(join(origin, ".gitignore"))) writeFileSync(join(origin, ".gitignore"), "node_modules\n.effect-ci\n");
  await nameDownloadableRelease(origin);
  execFileSync("sh", ["-c", lock], { cwd: origin, stdio: "ignore" });
  /** Container `name`: a folder with `revision` checked out, and the host's CLI. */
  const machine = (revision: string, name: string) => {
    const known = machines.get(`${revision} ${name}`);
    const workspace = known ?? realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-machine-"))), directory = join(workspace, "repository");
    if (!known) {
      machines.set(`${revision} ${name}`, workspace); t.after(() => rmSync(workspace, { recursive: true, force: true }));
      execFileSync("git", ["clone", "-q", origin, directory]); execFileSync("git", ["checkout", "-q", revision], { cwd: directory });
      mkdirSync(join(workspace, "bin")); writeFileSync(join(workspace, "bin/effect-ci"), `#!/bin/sh\nexec node ${cli} "$@"\n`, { mode: 0o755 });
      // The CLI's own program that sums up what a check read, as each Container has it: a pnpm install reads thousands of files.
      writeFileSync(join(workspace, "bin/check-reads-main.js"), `import ${JSON.stringify(new URL("../../../packages/cloudflare/src/check-reads-main.ts", import.meta.url).href)}\n`);
    }
    return {
      // The Container's paths and Linux's tools, in this folder.
      execute: async (command: string) => {
        const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", workspace).replaceAll("/usr/local/bin/effect-ci-trace", traceBinary()!).replaceAll("/home/node", process.env.HOME!)
          .replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")], { cwd: directory, encoding: "utf8", env: { ...env, CI: "true", PATH: `${join(workspace, "bin")}:${env.PATH}` } });
        return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
      },
      // A plan is what it wrote, by its hash.
      readFile: async (path: string) => existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8").replaceAll(path.includes("effect-ci-plan") ? "/workspace" : workspace, "/workspace") : undefined,
    };
  };
  const push = hostOf(artifacts, {}, revision => ({
    onApproval: () => "approved",
    files: (name, path) => machine(revision, name).readFile(path),
    onLaunch: async (launch, options, name) => {
      const at = machine(revision, name);
      const installed = launch.before && await at.execute(launch.before.command);
      if (installed?.exitCode) return installed;
      return launch.supersede ? superseded(options, launch, at) : await at.execute(launch.command);
    } }));
  const change = (path: string, text: string) => commit({ [path]: readFileSync(join(origin, path), "utf8") + text });
  return { commit, change, push: async (revision: string, given: { readonly red?: boolean } = {}) => {
    const started = Date.now(), ran = await push(revision, given);
    t.diagnostic(`${ran === "answered" ? "answered" : `ran ${ran.join(", ") || "nothing"}`} in ${Date.now() - started} ms`);
    return ran;
  } };
};
const e2e = { skip: !traceBinary() && "no tracer here", timeout: 600_000 };

test("npm scripts and no CI file: an empty commit and a README change start no run", e2e, async t => {
  const { commit, change, push } = await pushes(t, "zero-config", "true");
  assert.deepEqual(await push(commit()), ["build", "lint", "plan", "test"]);
  assert.equal(await push(commit()), "answered");
  assert.equal(await push(change("README.md", "\nOne more line.\n")), "answered");
  assert.deepEqual(await push(change("app/index.js", "// changed\n")), ["build", "lint", "test"], "planned with no Container");
  assert.deepEqual(await push(change("package.json", "\n")), ["build", "lint", "plan", "test"]);
  const ci = 'import * as CI from "@effect-ci/ci"\nconst one = CI.step("one", function* () { yield* (yield* CI.workspace).exec("cat app/index.js") })\nexport default CI.workflow("ci", function* () { yield* one })\n';
  assert.deepEqual(await push(commit({ ".agents/ci.ts": ci })), ["one", "plan"], "a ci.ts appears");
  assert.equal(await push(commit()), "answered");
  assert.notEqual(await push(commit({ ".agents/ci.ts": null })), "answered", "and is gone again");
});

test("a deploy hook a step calls with fetch: a push whose test fails never calls it, one whose test passes calls it once, and one that changes nothing starts no run", e2e, async t => {
  // In a process of its own: this one waits for every command it runs.
  const log = join(mkdtempSync(join(tmpdir(), "effect-ci-calls-")), "calls"), calls = () => readFileSync(log, "utf8");
  writeFileSync(log, "");
  const server = spawn(process.execPath, ["-e", `const server = require("node:http").createServer((request, response) => { require("node:fs").appendFileSync(${JSON.stringify(log)}, request.method + " " + request.url + "\\n"); response.end("ok") });
server.listen(0, "127.0.0.1", () => console.log(server.address().port))`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { server.kill(); rmSync(dirname(log), { recursive: true, force: true }); });
  const port = Number(await new Promise(done => server.stdout.once("data", done)));
  const { commit, push } = await pushes(t, "zero-config", "true");
  const ci = `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
const test = CI.step("test", function* () { yield* (yield* CI.workspace).exec("test ! -e red.txt") })
const lint = CI.step("lint", function* () { yield* (yield* CI.workspace).exec("true") })
const deploy = CI.step("deploy", function* () {
  yield* test
  const said = yield* Effect.promise(() => fetch("http://127.0.0.1:${port}/deploy", { method: "POST" }).then(answer => answer.text()))
  yield* Effect.logInfo(said)
})
export default CI.on({ Push: () => CI.all([lint, deploy]) })
`;
  assert.deepEqual(await push(commit({ ".agents/ci.ts": ci, "red.txt": "" }), { red: true }), ["deploy", "lint", "plan"]);
  assert.equal(calls(), "");
  await push(commit({ "red.txt": null }));
  assert.equal(calls(), "POST /deploy\n");
  assert.equal(await push(commit()), "answered");
  assert.equal(calls(), "POST /deploy\n");
});

test("a build asks a CI.always step first: every push asks, and the build runs only when the answer changed", e2e, async t => {
  // In a process of its own: this one waits for every command it runs. It answers with what `state` holds, and nothing for an empty one.
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-content-")), log = join(folder, "calls"), state = join(folder, "state");
  const calls = () => { const made = readFileSync(log, "utf8").split("\n").filter(Boolean); writeFileSync(log, ""); return made; };
  const content = (text: string) => writeFileSync(state, text);
  writeFileSync(log, ""); content("one");
  const server = spawn(process.execPath, ["-e", `const fs = require("node:fs"), server = require("node:http").createServer((request, response) => { fs.appendFileSync(${JSON.stringify(log)}, request.url + "\\n"); const text = fs.readFileSync(${JSON.stringify(state)}, "utf8"); if (text) response.setHeader("last-modified", text); response.end() })
server.listen(0, "127.0.0.1", () => console.log(server.address().port))`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { server.kill(); rmSync(folder, { recursive: true, force: true }); });
  const port = Number(await new Promise(done => server.stdout.once("data", done)));
  const { commit, push } = await pushes(t, "zero-config", "true");
  const ci = (more = "", ask = `return yield* Effect.promise(() => fetch("http://127.0.0.1:${port}/content").then(answer => answer.headers.get("last-modified")))`) => `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
const contentVersion = CI.step("check for updates", function* () { ${ask} }).pipe(CI.always)
const build = CI.step("build", function* () {
  yield* contentVersion
  ${more}
  yield* (yield* CI.workspace).exec("test ! -e red.txt")
})
export default CI.on({ Push: () => build })
`;
  const asked = ["check for updates"], both = ["build", ...asked];
  assert.deepEqual(await push(commit({ ".agents/ci.ts": ci() })), [...both, "plan"]);
  assert.deepEqual(calls(), ["/content"], "the build goes on with that one answer");
  assert.deepEqual(await push(commit()), asked, "no push is answered without asking");
  assert.deepEqual(await push(commit({ "README.md": "more" })), asked);
  assert.equal(calls().length, 2);
  content("two");
  assert.deepEqual(await push(commit()), both, "the same files, and another answer");
  assert.deepEqual(await push(commit()), asked);
  await t.test("its last run decides, also one that failed: back to the answer before it runs", async () => {
    content("three");
    assert.deepEqual(await push(commit({ "red.txt": "" }), { red: true }), both);
    content("two");
    assert.deepEqual(await push(commit({ "red.txt": null })), both);
    assert.deepEqual(await push(commit()), asked);
  });
  await t.test("no answer is never the same one", async () => {
    content("");
    for (const _ of [1, 2]) assert.deepEqual(await push(commit()), both);
    content("two");
    assert.deepEqual(await push(commit()), both);
  });
  await t.test("one answer for the whole run, also over an approval, which is asked each time", async () => {
    calls();
    const approves = commit({ ".agents/ci.ts": ci('yield* CI.approval({ title: "Ship it?" })') });
    assert.deepEqual(await push(approves), [...both, "plan"]);
    assert.deepEqual(calls(), ["/content"]);
    assert.deepEqual(await push(commit()), both);
  });
  await t.test("asked with a command, it is no answer to compare", async () => {
    await push(commit({ ".agents/ci.ts": ci("", `yield* (yield* CI.workspace).exec("curl -sI http://127.0.0.1:${port}/content"); return "ok"`) }));
    assert.deepEqual(await push(commit()), ["build"]);
  });
});

// Its build runs /bin/ps, whose reads macOS hides, so there the build rightly runs each time. A host's checks run on Linux.
test("a Vite+ project and no CI file: an empty commit and a README change start no run", { ...e2e, skip: e2e.skip || process.platform === "darwin" && "macOS hides what its build reads" }, async t => {
  const { commit, change, push } = await pushes(t, "vite-react-cloudflare", "pnpm install --lockfile-only --prefer-offline");
  assert.deepEqual(await push(commit()), ["build", "lint", "plan"]);
  assert.equal(await push(commit()), "answered");
  assert.equal(await push(change("README.md", "\nOne more line.\n")), "answered");
  assert.deepEqual(await push(change("vite.config.ts", "// changed\n")), ["build", "lint", "plan"]);
});

test("a run plans beside its own first steps, and once", async t => {
  const { commit, artifacts } = repository(t), { plan } = plannedSteps([{ id: "check-a", target: "check-a", dependencies: [], after: [] }]), revision = commit(files);
  for (const ref of ["refs/heads/feature", "refs/heads/main"]) {
    let asked = () => {}, plans = 0;
    const planning = new Promise<void>(resolve => { asked = resolve; }), late: string[] = [];
    const LOADER = { load: () => ({ getEntrypoint: () => ({ plan: async () => { plans++; asked(); return { needed: [], refusals: [], planned: JSON.stringify({ plan: { plan } }) }; } }) }) };
    // Each step waits for the plan: one that must end before the run plans never gets it.
    const onStep = async (name: string) => { if (await Promise.race([planning, new Promise(resolve => setTimeout(resolve, 2_000, "late"))]) === "late") late.push(name); };
    const { started, failure } = await run({ repository: url, ref, revision }, { environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, LOADER }, onStep });
    assert.equal(failure, undefined, String(failure));
    assert.deepEqual([late, plans, started], [[], 1, ["run-1:step=check-a"]], ref);
  }
});

const files: Files = { ".agents/ci.ts": "export default 1", "README.md": "1", "a/input.txt": "1", "b/input.txt": "1" };

for (const container of [false, true]) test(`planned in ${container ? "a Container" : "the sandbox"}: an empty commit and a README change start no run; a changed input or ci.ts does`, async t => {
  const { commit, push } = host(t, { container }), all = container ? ["check-a", "check-b", "plan"] : ["check-a", "check-b"];
  assert.deepEqual(await push(commit(files)), all);
  assert.equal(await push(commit(files)), "answered");
  assert.equal(await push(commit({ ...files, "README.md": "2" })), "answered");
  assert.deepEqual(await push(commit({ ...files, "b/input.txt": "2" })), ["check-b"], "planned with no Container, and check-a is reused");
  const other = { ...files, "b/input.txt": "2", ".agents/ci.ts": "export default 2" };
  assert.deepEqual(await push(commit(other)), container ? ["plan"] : [], "a run plans the new ci.ts");
  assert.equal(await push(commit(other)), "answered");
});

test("a check that reads the commit starts a run on every push", async t => {
  const { commit, push } = host(t, { names: ["EFFECT_CI_REVISION"] });
  await push(commit(files));
  assert.deepEqual(await push(commit(files)), ["check-a"]);
});

test("a CI.always check starts a run on every push", async t => {
  const { commit, push } = host(t, { always: true });
  await push(commit(files));
  assert.deepEqual(await push(commit(files)), ["check-a"]);
});

test("a changed secret starts a run", async t => {
  const { commit, push } = host(t, { secret: true });
  await push(commit(files));
  assert.equal(await push(commit(files)), "answered");
  assert.deepEqual(await push(commit(files), { token: "two" }), ["check-a"]);
});

test("red runs before the first green one: a Container plans each, and the next push is answered", async t => {
  const { commit, push } = host(t, { container: true }), red = { ...files, "b/red.txt": "" };
  await push(commit(red), { red: true });
  await push(commit(red), { red: true });
  await push(commit({ ...red, "b/input.txt": "2" }), { red: true });
  await push(commit({ "b/red.txt": null }));
  assert.equal(await push(commit()), "answered");
});

for (const container of [false, true]) test(`planned in ${container ? "a Container" : "the sandbox"}: a green run that went on without a failed check answers nothing`, async t => {
  const { commit, push } = host(t, { container, optional: true }), all = container ? ["check-a", "check-b", "plan"] : ["check-a", "check-b"];
  assert.deepEqual(await push(commit({ ...files, "b/red.txt": "" })), container ? [...all, "plan after check-b"] : all);
  assert.deepEqual(await push(commit()), container ? ["check-b", "plan", "plan after check-b"] : ["check-b"], "what failed runs again");
  assert.deepEqual(await push(commit({ "b/red.txt": null })), container ? ["check-b", "plan"] : ["check-b"]);
  assert.equal(await push(commit()), "answered", "once nothing fails");
});

for (const container of [false, true]) test(`planned in ${container ? "a Container" : "the sandbox"}: a workflow that runs whole answers nothing`, async t => {
  const { commit, push } = host(t, { container, whole: true });
  await push(commit(files));
  assert.notEqual(await push(commit()), "answered");
});
