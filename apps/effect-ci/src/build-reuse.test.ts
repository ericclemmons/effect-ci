// `main` ships the build that already passed: the host's real runs of a branch, the merge queue and main, each check with the real CLI
// and tracer in a checkout of its own, and what its build wrote in the host's store. Every build and every deploy is counted.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import * as CIInternal from "@effect-ci/ci/internal";
import { broughtPath } from "@effect-ci/ci/kept-build";
import { traceBinary } from "@effect-ci/ci/trace";
import { BranchState, runSuperseded } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { dispatchArtifactsPush, rebased, startLandedRun, startQueueRun } from "./artifacts-push.ts";
import { runEnvironment } from "./deploy-credentials.ts";
import { run } from "./standalone-run.test-support.ts";

type Files = Readonly<Record<string, string | null>>;
const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};
const cli = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";

/** A host with one project: `files`, over a small one whose `build.mjs` copies app.txt to dist and whose `deploy.mjs` ships all of dist. */
const host = (t: TestContext, files: Files, values: Readonly<Record<string, string>> = {}) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-build-reuse-"))), origin = join(folder, "repository"), log = join(folder, "log");
  mkdirSync(origin); writeFileSync(log, "");
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (files: Files = {}) => {
    for (const [path, text] of Object.entries(files)) if (text === null) rmSync(join(origin, path)); else { mkdirSync(dirname(join(origin, path)), { recursive: true }); writeFileSync(join(origin, path), text); }
    git("add", "-A"); git("commit", "-qm", "c", "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  commit({ "package.json": '{"name":"app","private":true,"type":"module"}', "package-lock.json": '{"name":"app","lockfileVersion":3,"requires":true,"packages":{"":{"name":"app"}}}', ".gitignore": "node_modules\n.effect-ci\ndist\n", "app.txt": "one", "README.md": "1", "log-path": log,
    "build.mjs": `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, "build\\n"); fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/app.txt", fs.readFileSync("app.txt")); for (const extra of process.argv.slice(2)) fs.writeFileSync("dist/z" + extra, fs.existsSync(extra) ? fs.readFileSync(extra) : extra)`,
    "deploy.mjs": `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, "deploy " + fs.readdirSync("dist").sort().map(name => fs.readFileSync("dist/" + name, "utf8").trim()).join(" ") + "\\n")`, ...files });
  const artifacts = { get: async () => ({ info: async () => ({ defaultBranch: "main", remote: url }), log: async () => [],
    readCommit: async (id: string) => ({ treeHash: git("rev-parse", `${id}^{tree}`), parents: [] }),
    readTree: async (hash: string) => git("ls-tree", hash).split("\n").filter(Boolean).map(line => { const [mode, type, hash, name] = line.split(/\s/); return { mode, type, hash, name }; }),
    readBlob: async (hash: string) => new Blob([execFileSync("git", ["cat-file", "blob", hash], { cwd: origin })]),
    createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) } as unknown as Artifacts;
  const landed: string[] = [], index = new Map<string, string>(), branches = new Map<string, BranchState>(), kept = new Map<string, Buffer>(), machines = new Map<string, string>();
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  const store = { landed: async (_repo: string, name: string, commit: string) => name === "main" && landed.includes(commit), landings: async () => landed, forRepository: async () => [], acquire: async () => true,
    runFor: async (_repo: string, key: string) => index.get(key), setRunFor: async (_repo: string, key: string, id: string) => { index.set(key, id); } };
  const environment = { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, ...values };
  const created: Array<{ readonly id: string; readonly params: { readonly revision: string } }> = [], ended = new Map<string, string>();
  const workflow = { create: async (made: never) => { created.push(made); }, get: async (id: string) => { if (!ended.has(id)) throw Error("no such run"); return { status: async () => ({ status: ended.get(id) }) }; } } as never;
  const { EFFECT_CI_TRACED: _, ...env } = process.env;
  /** Container `name`: a folder with `revision` checked out, and the host's CLI with its programs beside it. */
  const machine = (revision: string, name: string, given: Readonly<Record<string, string>> = {}) => {
    const known = machines.get(name), workspace = known ?? realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-machine-"))), directory = join(workspace, "repository"), here = (text: string) => text.replaceAll(broughtPath, join(workspace, "brought"));
    if (!known) {
      machines.set(name, workspace); t.after(() => rmSync(workspace, { recursive: true, force: true }));
      execFileSync("git", ["clone", "-q", origin, directory]); execFileSync("git", ["checkout", "-q", revision], { cwd: directory });
      mkdirSync(join(workspace, "bin")); writeFileSync(join(workspace, "bin/effect-ci"), `#!/bin/sh\nexec node ${cli} "$@"\n`, { mode: 0o755 });
      for (const [program, path] of [["check-reads-main", "cloudflare/src"], ["folder-look-main", "ci/src"]] as const)
        writeFileSync(join(workspace, `bin/${program}.js`), `import ${JSON.stringify(new URL(`../../../packages/${path}/${program}.ts`, import.meta.url).href)}\n`);
    }
    return {
      execute: async (command: string) => {
        const done = spawnSync("/bin/sh", ["-c", here(command).replaceAll("/workspace", workspace).replaceAll("/usr/local/bin/effect-ci-trace", traceBinary()!).replaceAll("/home/node", process.env.HOME!)
          .replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum")], { cwd: directory, encoding: "utf8", env: { ...env, ...given, CI: "true", PATH: `${join(workspace, "bin")}:${env.PATH}` } });
        return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
      },
      readFile: async (path: string) => existsSync(join(directory, path)) ? readFileSync(join(directory, path), "utf8").replaceAll(workspace, "/workspace") : undefined,
      files: {
        keep: (path: string, size: number, record: (file: { readonly key: string; readonly hash: string; readonly size: number } | { readonly no: string }) => Promise<void>) => {
          if (full) { keeping.push(record({ no: "the build before it couldn't be stored" })); return; }
          const bytes = readFileSync(join(directory, path)), key = `${kept.size}`;
          assert.equal(bytes.length, size);
          kept.set(key, bytes);
          keeping.push(record({ key, size, hash: createHash("sha256").update(bytes).digest("hex") }));
        },
        bring: async ({ key }: { readonly key: string }) => { if (!kept.has(key)) return false; writeFileSync(join(workspace, "brought"), kept.get(key)!); return true; },
      },
    };
  };
  const keeping: Promise<void>[] = [], printed: string[] = [];
  let whileAsked = () => {}, lost = false, full = false;
  const execute = async ({ id, params }: (typeof created)[number], { red = false } = {}) => {
    printed.length = 0;
    const at = (name: string) => machine(params.revision, `${id} ${name}`);
    const { failure } = await run(params, { environment, store, object: (kind, id) => kind === "Branch" ? branch(id) : undefined, tracesPlan: true, onApproval: () => { whileAsked(); return "approved"; }, lost: () => { const gone = lost; lost = false; if (gone) machines.clear(); return gone; },
      files: (name, path) => at(name).readFile(path),
      onLaunch: async (launch, options, name) => {
        const container = machine(params.revision, `${id} ${name}`, { ...await options?.variables?.plain?.() ?? await runEnvironment({} as never, { instanceId: "", ...params } as never, async () => {}), ...(launch.supersede?.variables?.STAGE ? { STAGE: "placeholder", EFFECT_CI_ENV: "STAGE" } : {}) }), { stepId, command, root, cwd, supersede } = launch, installed = launch.before && await container.execute(launch.before.command);
        if (installed?.exitCode) return installed;
        const result = supersede ? await runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {}, ...container }) : await container.execute(command);
        printed.push(`${result.stdout}${result.stderr}`);
        return result;
      } }, id);
    await Promise.all(keeping);
    ended.set(id, failure ? "errored" : "complete");
    assert.equal(!!failure, red, `${String(failure)}\n${printed.join("\n")}`);
    const ran = readFileSync(log, "utf8").split("\n").filter(Boolean);
    writeFileSync(log, "");
    return ran;
  };
  const started = async (start: () => Promise<unknown>, given?: { readonly red?: boolean }) => { const before = created.length; await start(); return created.length > before ? execute(created.at(-1)!, given) : []; };
  return {
    commit, git, kept,
    /** What happens while a person is asked, before the yes. */
    asked: (happens: () => void) => { whileAsked = happens; },
    /** From now on the store takes nothing. */
    fill: () => { full = true; },
    /** The Container that asked is gone when the yes comes. */
    lose: () => { lost = true; },
    /** What the last run's checks printed. */
    printed: () => printed.join("\n"),
    push: (revision: string, given?: { readonly red?: boolean; readonly branch?: string }) => started(() => dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme", repoName: "app" }, payload: { ref: `refs/heads/${given?.branch ?? "feature"}`, after: revision } } as never, environment, workflow, store as never), given),
    /** The queue's run of `revision`, `after` as the queue rebased it, then main's once it landed. */
    land: async (revision: string, given?: { readonly red?: boolean; readonly after?: string }) => {
      if (given?.after) await rebased(store as never, "app", given.after, revision);
      const queue = await started(() => startQueueRun(environment, workflow, store as never, "app", "main", revision));
      landed.unshift(revision);
      return [queue, await started(() => startLandedRun(environment, workflow, store as never, "app", "main", revision), given)] as const;
    },
  };
};
const e2e = { skip: !traceBinary() && "no tracer here", timeout: 600_000 };

const sh = (command: string) => `yield* (yield* CI.workspace).exec(${JSON.stringify(command)})`;
/** `build` on every push and in the queue, and `deploy` on main, which starts with it. */
const ci = ({ before = "", build = sh("node build.mjs"), deploy = sh("node deploy.mjs"), more = "" } = {}) => `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as fs from "node:fs"
${more}
const build = CI.step("build", function* () { ${build} })
const deploy = CI.step("deploy", function* () { ${before}; yield* build; ${deploy} })
export default CI.on({ MergeQueue: build, Push: ({ branch }) => (branch === "main" ? deploy : build) })
`;

test("a squash with the same bytes: main deploys the branch's build", e2e, async t => {
  const { commit, push, land, printed } = host(t, { ".agents/ci.ts": ci() });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  assert.deepEqual(await land(commit()), [[], ["deploy two"]], printed());
  assert.match(printed(), /reused from [0-9a-f]{7}, built just now: inputs unchanged/);
});

test("main moved: nothing the build read changed, or something did", e2e, async t => {
  const { commit, push, land, printed } = host(t, { ".agents/ci.ts": ci() });
  const after = commit({ "app.txt": "two" });
  assert.deepEqual(await push(after), ["build"]);
  // Another change landed first, so the queue rebased this one.
  assert.deepEqual(await land(commit({ "README.md": "2" }), { after }), [[], ["deploy two"]], printed());
  // And one the build reads: the queue builds the two together, once, and main ships that.
  assert.deepEqual(await land(commit({ "app.txt": "three" }), { after }), [["build"], ["deploy three"]], printed());
  assert.match(printed(), /reused from [0-9a-f]{7}, built just now: same commit/);
  // Nothing deploy or its build read changed. A revert ships what it brings back.
  assert.deepEqual(await land(commit({ "README.md": "3" })), [[], []], printed());
  assert.deepEqual((await land(commit({ "app.txt": "two" })))[1], ["deploy two"], printed());
});

test("three agents at once: no code is built twice", e2e, async t => {
  const agents = ["a", "b", "c"], { commit, git, push, land } = host(t, { ".agents/ci.ts": ci(), "src/main.txt": "main",
    "build.mjs": `import fs from "node:fs"; const code = fs.readdirSync("src").map(name => fs.readFileSync("src/" + name, "utf8")).join("+"); fs.appendFileSync(fs.readFileSync("log-path", "utf8"), "build " + code + "\\n"); fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/app.txt", code)`,
  });
  const base = git("rev-parse", "HEAD"), pushed: string[] = [], ran: string[] = [];
  for (const name of agents) { git("checkout", "-q", "--detach", base); pushed.push(commit({ [`src/${name}.txt`]: name })); ran.push(...await push(pushed.at(-1)!, { branch: name })); }
  git("checkout", "-q", "--detach", base);
  for (const [at, name] of agents.entries()) ran.push(...(await land(commit({ [`src/${name}.txt`]: name }), { after: pushed[at]! })).flat());
  const builds = ran.filter(line => line.startsWith("build"));
  assert.deepEqual(builds, [...new Set(builds)]);
  assert.deepEqual(ran, ["build a+main", "build b+main", "build c+main", "deploy a+main", "build a+b+main", "deploy a+b+main", "build a+b+c+main", "deploy a+b+c+main"]);
});

test("a build that couldn't be stored: main builds again, and says why", e2e, async t => {
  const { commit, push, land, printed, fill } = host(t, { ".agents/ci.ts": ci() });
  fill();
  await push(commit({ "app.txt": "two" }));
  assert.deepEqual((await land(commit()))[1], ["build", "deploy two"], printed());
  assert.match(printed(), /ran, the build before it couldn't be stored/);
});

test("a deploy that fails after a reused build says what isn't there", e2e, async t => {
  const { commit, push, land, printed } = host(t, { ".agents/ci.ts": ci(), "deploy.mjs": "process.exit(1)" });
  await push(commit({ "app.txt": "two" }));
  await land(commit(), { red: true });
  assert.match(printed(), /effect-ci: 'build' was reused from [0-9a-f]{7}, built just now: inputs unchanged\. Only what it wrote in the project is here/);
});

test("what deploy did before it asks for the build: it builds there", e2e, async t => {
  const env = { ".env": "staging", ".env.production": "production" };
  for (const before of [sh("cp .env.production .env"), 'fs.copyFileSync(".env.production", ".env")', 'yield* Effect.promise(async () => fs.copyFileSync(".env.production", ".env"))', 'fs.writeFileSync("node_modules.txt", "1"); fs.copyFileSync(".env.production", ".env")']) await t.test(before, async t => {
    const { commit, push, land, printed } = host(t, { ...env, ".agents/ci.ts": ci({ before, build: sh("node build.mjs .env") }) });
    assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
    const [queue, main] = await land(commit());
    assert.deepEqual([queue, main[0]], [[], "build"], printed());
    if (before.includes(".env.")) assert.equal(main[1], "deploy two production", printed());
  });
});

test("another build with the same step id", e2e, async t => {
  await t.test("from a function that is given which", async t => {
    const { commit, push, land, printed } = host(t, { ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
const build = (stage) => CI.step("build", function* () { yield* (yield* CI.workspace).exec(\`node build.mjs \${stage}\`) })
const staging = build("staging"), production = build("production")
const deploy = CI.step("deploy", function* () { yield* production; ${sh("node deploy.mjs")} })
export default CI.on({ MergeQueue: staging, Push: ({ branch }) => (branch === "main" ? deploy : staging) })
` });
    assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
    assert.deepEqual((await land(commit()))[1], ["build", "deploy two production"], printed());
  });
  await t.test("whose commands are others on main", async t => {
    const { commit, push, land, printed } = host(t, { ".agents/ci.ts": ci({ build: 'const event = yield* CI.WorkflowEvent; yield* (yield* CI.workspace).exec(`node build.mjs ${event._tag === "Push" && event.branch === "main" ? "production" : "staging"}`)' }) });
    assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
    assert.equal((await land(commit()))[1].at(-1), "deploy two production", printed());
  });
});

test("a build that deploy gives something through Effect: it builds there", e2e, async t => {
  const ships = sh("node deploy.mjs"), start = `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as Layer from "effect/Layer"
import * as fs from "node:fs"
const Stage = Context.Reference("Stage", { defaultValue: () => "staging" })
`, from = (stage: string) => `const build = CI.step("build", function* () { fs.writeFileSync("stage.txt", yield* ${stage}); ${sh("node build.mjs stage.txt")} })`;
  for (const [what, stage, deploy] of [
    ["around its body", "Stage", `() => Effect.gen(function* () { yield* build; ${ships} }).pipe(Effect.provideService(Stage, "production"))`],
    ["to the build", "Stage", `function* () { yield* build.pipe(Effect.provideService(Stage, "production")); ${ships} }`],
    ["as a layer", "Stage", `function* () { yield* build.pipe(Effect.provide(Layer.succeed(Stage, "production"))); ${ships} }`],
    ["as a ConfigProvider", 'Config.String("STAGE").pipe(Config.withDefault("staging"))', `function* () { yield* build.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ STAGE: "production" }))); ${ships} }`],
  ] as const) await t.test(what, async t => {
    const { commit, push, land, printed } = host(t, { ".agents/ci.ts": `${start}${from(stage)}
const deploy = CI.step("deploy", ${deploy})
export default CI.on({ MergeQueue: build, Push: ({ branch }) => (branch === "main" ? deploy : build) })
` });
    assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
    assert.deepEqual((await land(commit()))[1], ["build", "deploy two production"], printed());
    assert.match(printed(), /ran, it is given its own /);
  });
});

test("a Container size is nothing a build is given: main deploys the branch's build", e2e, async t => {
  const sized = (step: string) => `${step}.pipe(Effect.provide(CI.container({ memory: "8 GiB" })))`, ships = sh("node deploy.mjs");
  for (const [what, body, workflow] of [
    ["around both", `yield* build; ${ships}`, `{ MergeQueue: ${sized("build")}, Push: ({ branch }) => ${sized('(branch === "main" ? deploy : build)')} }`],
    ["around the build in deploy", `yield* ${sized("build")}; ${ships}`, '{ MergeQueue: build, Push: ({ branch }) => (branch === "main" ? deploy : build) }'],
    ["around deploy", `yield* build; ${ships}`, `{ MergeQueue: build, Push: ({ branch }) => (branch === "main" ? ${sized("deploy")} : build) }`],
  ] as const) await t.test(what, async t => {
    const { commit, push, land, printed } = host(t, { ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
const build = CI.step("build", function* () { ${sh("node build.mjs")} })
const deploy = CI.step("deploy", function* () { ${body} })
export default CI.on(${workflow})
` });
    assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
    assert.deepEqual(await land(commit()), [[], ["deploy two"]], printed());
  });
});

test("a build that uses a variable deploy changes: it builds there", e2e, async t => {
  const reads = `function* () { fs.writeFileSync("stage.txt", settings.stage); ${sh("node build.mjs stage.txt")} }`;
  // Changed in deploy's own body, a Container of its own could miss it: then the workflow runs whole.
  const whole = host(t, { ".agents/ci.ts": ci({ before: `settings.stage = "production"`, more: `const settings = { stage: "staging" }`, build: `fs.writeFileSync("stage.txt", settings.stage); ${sh("node build.mjs stage.txt")}` }) });
  await whole.push(whole.commit({ "app.txt": "two" }));
  assert.deepEqual((await whole.land(whole.commit()))[1], ["build", "deploy two production"], whole.printed());
  for (const [what, steps] of [
    ["itself", `const build = CI.step("build", ${reads})`],
    ["in a step it uses", `const files = CI.step("files", ${reads})\nconst build = CI.step("build", function* () { yield* files; ${sh("node -e 0")} })`],
  ] as const) await t.test(what, async t => {
    const { commit, push, land, printed } = host(t, { ".agents/ci.ts": ci({ before: `use("production")`, more: `const settings = { stage: "staging" }\nconst use = (stage: string) => { settings.stage = stage }` })
      .replace(/^const build = .*$/m, () => steps) });
    assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
    assert.deepEqual((await land(commit()))[1], ["build", "deploy two production"], printed());
    assert.match(printed(), /ran, it uses 'settings', which ci\.ts changes while it runs/);
  });
});

test("the commit id in a build: built again, and it says why", e2e, async t => {
  const { commit, push, land, printed } = host(t, { "commit.mjs": `import "./build.mjs"; import fs from "node:fs"; fs.writeFileSync("dist/commit", fs.readFileSync(".git/HEAD"))`, ".agents/ci.ts": ci({ build: sh("node commit.mjs") }) });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  const revision = commit(), [queue, main] = await land(revision);
  assert.equal([...queue, ...main].filter(line => line === "build").length, 1, "once: in the queue, or on main");
  assert.equal(main.at(-1), `deploy two ${revision}`, printed());
});

test("everything the build wrote comes along, and what it removed is gone", e2e, async t => {
  const build = [
    "set -e", "node build.mjs", "mkdir -p .output/deep dist/empty", "echo hidden > .output/deep/.config", "echo run > dist/run.sh", "chmod 755 dist/run.sh", "ln -s app.txt dist/link",
    "rm removed.txt", "echo more >> appended.txt", "echo new > untracked.txt"].join("\n");
  const see = `import fs from "node:fs"; fs.appendFileSync(process.argv[2], JSON.stringify([fs.readFileSync(".output/deep/.config", "utf8"), fs.statSync("dist/run.sh").mode & 0o777, fs.readlinkSync("dist/link"), fs.existsSync("dist/empty"), fs.existsSync("removed.txt"), fs.readFileSync("appended.txt", "utf8"), fs.readFileSync("untracked.txt", "utf8")]) + "\\n")`;
  const { commit, push, land, printed } = host(t, { "removed.txt": "1", "appended.txt": "start\n", "see.mjs": see, "all.sh": build, ".agents/ci.ts": ci({ build: sh("sh all.sh"), deploy: 'yield* (yield* CI.workspace).exec(`node see.mjs ${fs.readFileSync("log-path", "utf8")}`)' }) });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  assert.deepEqual(await land(commit()), [[], [JSON.stringify(["hidden\n", 0o755, "app.txt", true, false, "start\nmore\n", "new\n"])]], printed());
});

test("what the build returned comes along", e2e, async t => {
  const { commit, push, land, printed } = host(t, { ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
const build = CI.step("build", function* () { ${sh("node build.mjs")}; return { name: "v1", at: new Date(0) } })
const deploy = CI.step("deploy", function* () { const built = yield* build; yield* (yield* CI.workspace).exec(\`echo \${built.name}-\${built.at.getTime()} > dist/z && node deploy.mjs\`) })
export default CI.on({ MergeQueue: build, Push: ({ branch }) => (branch === "main" ? deploy : build) })
` });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  const [, main] = await land(commit());
  assert.equal(main.at(-1), "deploy two v1-0", printed());
});

test("a build that is no longer kept is made again", e2e, async t => {
  const { commit, push, land, printed, kept } = host(t, { ".agents/ci.ts": ci() });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  kept.clear();
  assert.deepEqual(await land(commit()), [[], ["build", "deploy two"]], printed());
  assert.match(printed(), /ran, the build from [0-9a-f]{7} is no longer kept/);
});

test("a build chosen before a question is what ships after the yes", e2e, async t => {
  const { commit, push, land, printed } = host(t, { ".agents/ci.ts": ci({ deploy: `yield* (yield* CI.Approval).request({ id: "ship", title: "Ship?", summary: "" }); ${sh("node deploy.mjs")}` }) });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  assert.deepEqual(await land(commit()), [[], ["deploy two"]], printed());
});

test("the chosen build is deleted while the question waits: the yes still ships that one", e2e, async t => {
  const { commit, push, land, printed, kept, asked } = host(t, { ".agents/ci.ts": ci({ deploy: `yield* (yield* CI.Approval).request({ id: "ship", title: "Ship?", summary: "" }); ${sh("node deploy.mjs")}` }) });
  let asks = 0;
  asked(() => { asks++; kept.clear(); });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  assert.deepEqual(await land(commit()), [[], ["deploy two"]], printed());
  assert.deepEqual([asks, kept.size], [1, 0]);
});

test("the build and the Container that asked are both gone: that yes ships nothing, and the new build is asked about", e2e, async t => {
  const { commit, push, land, printed, kept, asked, lose } = host(t, { ".agents/ci.ts": ci({ deploy: `yield* (yield* CI.Approval).request({ id: "ship", title: "Ship?", summary: "" }); ${sh("node deploy.mjs")}` }) });
  let asks = 0;
  asked(() => { if (asks++ === 0) { kept.clear(); lose(); } });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  assert.deepEqual(await land(commit()), [[], ["build", "deploy two"]], printed());
  assert.equal(asks, 2);
});

test("a rebased commit takes its branch's pass only when nothing the check read changed", e2e, async t => {
  for (const [what, onMain, runs] of [
    ["main changed another file", [{ "README.md": "2" }], []],
    ["main changed a file it read", [{ "other.txt": "2" }], ["build"]],
    ["main changed it, then something else", [{ "other.txt": "2" }, { "README.md": "2" }], ["build"]],
    ["main added a file to a folder it listed", [{ "src/new.txt": "2" }], ["build"]],
    ["main changed it and changed it back", [{ "other.txt": "2" }, { "other.txt": "1" }], []],
  ] as ReadonlyArray<readonly [string, ReadonlyArray<Files>, ReadonlyArray<string>]>) await t.test(what, async t => {
    const { commit, git, push, land, printed } = host(t, { ".agents/ci.ts": ci({ build: sh("node check.mjs") }), "other.txt": "1", "src/a.txt": "1",
      "check.mjs": 'import "./build.mjs"; import fs from "node:fs"; fs.readFileSync("other.txt"); fs.readdirSync("src")' });
    const base = git("rev-parse", "HEAD"), after = commit({ "app.txt": "two" });
    assert.deepEqual(await push(after), ["build"]);
    git("checkout", "-q", "--detach", base);
    for (const files of onMain) commit(files);
    const [queue, main] = await land(commit({ "app.txt": "two" }), { after });
    assert.deepEqual([queue, main], [runs, ["deploy two"]], printed());
  });
});

test("beside another build in the same folder: it builds", e2e, async t => {
  const { commit, push, land, printed } = host(t, { ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
const build = CI.step("build", function* () { ${sh("node build.mjs")} })
const docs = CI.step("docs", function* () { ${sh("node docs.mjs")} })
const deploy = CI.step("deploy", function* () { yield* CI.all([build, docs]); ${sh("node deploy.mjs")} })
export default CI.on({ MergeQueue: build, Push: ({ branch }) => (branch === "main" ? deploy : build) })
`, "docs.mjs": 'import fs from "node:fs"; fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/z", "docs")' });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  const [, main] = await land(commit());
  assert.equal(main.at(-1), "deploy two docs", printed());
  assert.equal(main[0], "build");
});

test("a value the build declared and a host gives it: never kept", e2e, async t => {
  const { commit, push, land, printed, kept } = host(t, { ".agents/ci.ts": ci({ build: `yield* CI.env("STAGE"); ${sh("node build.mjs")}` }) }, { EFFECT_CI_SECRET_STAGE: "s3cret-stage" });
  assert.deepEqual(await push(commit({ "app.txt": "two" })), ["build"]);
  assert.equal(kept.size, 0);
  assert.equal((await land(commit()))[1].at(-1), "deploy two", printed());
  assert.equal(kept.size, 0);
});

// Without the tracer: also where the tests themselves are traced.
test("the CLI uses a brought build only where nothing happened before it", { timeout: 120_000 }, async t => {
  const said = "reused from 1234567, built 2 hours ago: inputs unchanged";
  for (const [before, expected] of [
    ["", said], ['process.env.MODE = "production"', "ran, a variable was set before it"], ['fs.writeFileSync(".env", "production")', "ran, .env was changed before it"],
    ['fs.appendFileSync("app.txt", "more")', "ran, app.txt was changed before it"],
  ] as const) await t.test(before || "nothing", () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-brought-"))), directory = join(folder, "app"), git = (...args: ReadonlyArray<string>) => execFileSync("git", args, { cwd: directory });
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    mkdirSync(join(directory, ".agents"), { recursive: true });
    for (const [path, text] of Object.entries({ "package.json": '{"name":"app","private":true,"type":"module"}', ".gitignore": "node_modules\n.effect-ci\ndist\n.env\n", "app.txt": "one", "build.mjs": 'import fs from "node:fs"; fs.mkdirSync("dist"); fs.writeFileSync("dist/app.txt", "built here")', "deploy.mjs": 'import fs from "node:fs"; console.log("shipped " + fs.readFileSync("dist/app.txt"))', ".agents/ci.ts": ci({ before }) })) writeFileSync(join(directory, path), text);
    git("init", "-q", "-b", "main"); git("add", "-A"); git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "c");
    const path = join(folder, "brought"), pack = { version: 1, files: [["dist/app.txt", 0o644, 7]], gone: [], empty: [], returned: JSON.stringify([["build", null]]) };
    writeFileSync(path, `${JSON.stringify(pack)}\nbrought`);
    // What is written less than 50 ms before the CLI starts counts as changed: file systems' clocks are a little behind.
    execFileSync("sleep", ["0.2"]);
    const { EFFECT_CI_TRACED: _, ...env } = process.env;
    const { stdout, stderr, status } = spawnSync("node", [cli, "run", "--step=deploy", "--needs=build", "--format=text"], { cwd: directory, encoding: "utf8", env: { ...env, CI: "true", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_CHECK: "1", EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main", GITHUB_REF_NAME: "main",
      EFFECT_CI_BROUGHT: JSON.stringify({ id: "build", path, said }) } });
    assert.equal(status, 0, stdout + stderr);
    assert.ok(stdout.includes(expected), stdout + stderr);
    assert.ok(stdout.includes(before ? "shipped built here" : "shipped brought"), stdout);
  });
});
