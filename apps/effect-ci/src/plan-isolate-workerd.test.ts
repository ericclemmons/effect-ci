// The plan sandbox (plan-isolate.ts) in real workerd (Miniflare's Worker Loader): this repository's
// own .agents/ci.ts and every example must plan there. One that doesn't costs its host a plan
// Container and a checkout on every push (4-9 s, #889), so it fails here instead.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import { checkCommands, checksBeforeImage, plannedChecks } from "./standalone-program.ts";

const require = createRequire(import.meta.url);
const pluginPath = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [pluginPath] }));
const { build } = require(require.resolve("esbuild", { paths: [pluginPath] }));
const repository = fileURLToPath(new URL("../../../", import.meta.url));

// Reads the project on disk through the test's own service, as the host reads the pushed commit.
const worker = `
import { planInIsolate } from "./plan-isolate.ts";
import { commitCliVersion, planEvent, workflowManifest } from "./plan-manifest.ts";
/** Artifacts, over a local Git repository. */
const artifacts = { get: async repo => {
  const git = async (...args) => (await fetch("http://git/" + encodeURIComponent(repo) + "/" + args.map(encodeURIComponent).join("/"))).arrayBuffer();
  const text = async (...args) => new TextDecoder().decode(await git(...args)).trim();
  return { info: async () => ({ defaultBranch: "main" }), [Symbol.dispose]() {},
    readCommit: async hash => ({ treeHash: await text("rev-parse", hash + "^{tree}") }),
    readTree: async hash => (await text("ls-tree", hash)).split("\\n").filter(Boolean).map(line => {
      const [, mode, type, hash, name] = /^(\\d+) (\\w+) (\\w+)\\t(.*)$/.exec(line);
      return { name, hash, type: mode === "120000" ? "symlink" : mode === "100755" ? "exec" : type };
    }),
    readBlob: async hash => new Blob([await git("cat-file", "blob", hash)]) };
} };
const plans = { workflowPath: ".agents/ci.ts", goals: [], cwd: "/workspace/repository" };
export default { async fetch(request, env) {
  if (new URL(request.url).pathname === "/push") {
    const { repo, revision, run } = await request.json();
    return Response.json(await workflowManifest({ ...plans, loader: env.LOADER, artifacts, repo, revision, event: planEvent({ ...run, revision }) }));
  }
  if (new URL(request.url).pathname === "/version") return Response.json({ version: await commitCliVersion({ artifacts, ...await request.json() }) });
  const { project, ...options } = await request.json();
  const read = async path => {
    const response = await fetch("http://files/" + encodeURIComponent(project) + "/" + encodeURIComponent(path));
    if (response.status === 404) return { absent: true };
    return response.headers.get("kind") === "dir" ? { dir: await response.json() } : { file: new Uint8Array(await response.arrayBuffer()) };
  };
  return Response.json(await planInIsolate({ loader: env.LOADER, read, goals: [], cwd: "/workspace/repository", ...options }));
} };`;

let host: { dispatchFetch: (url: string, init: RequestInit) => Promise<Response>; dispose: () => Promise<void> };
before(async () => {
  const { outputFiles } = await build({
    stdin: { contents: worker, resolveDir: fileURLToPath(new URL(".", import.meta.url)), sourcefile: "plan-probe.ts", loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", external: ["cloudflare:workers", "node:*"],
  });
  host = new Miniflare({ workers: [{ config: { name: "plan-probe", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    env: { LOADER: { type: "worker-loader" } },
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: outputFiles[0].text } } } },
    dev: { outboundService: { type: "fetcher", handler: async (request: Request) => new URL(request.url).hostname === "git" ? gitObject(request.url) : commitFile(request.url) } } }] });
});
after(() => host?.dispose());

const commitFile = (url: string) => {
  const [project, path] = new URL(url).pathname.slice(1).split("/").map(decodeURIComponent) as [string, string];
  const file = join(project, path);
  if (!existsSync(file)) return new Response(null, { status: 404 });
  return statSync(file).isDirectory()
    ? Response.json(readdirSync(file).filter(name => name !== "node_modules"), { headers: { kind: "dir" } })
    : new Response(readFileSync(file));
};
const gitObject = (url: string) => {
  const [repo, ...args] = new URL(url).pathname.slice(1).split("/").map(decodeURIComponent) as [string, ...string[]];
  return new Response(execFileSync("git", args, { cwd: repo }));
};
type Planned = { planned?: { imaged?: string[]; plan: { plan: { nodes: ReadonlyArray<{ id: string; target?: string; condition?: unknown }> }; error?: { message: string } } };
  goals: ReadonlyArray<string>; reads: ReadonlyArray<string>; dirs: ReadonlyArray<string>; refused?: string; timings?: unknown };
const plan = async (project: string, options: { event?: { name: string; ref?: string }; image?: string; cwd?: string; goals?: ReadonlyArray<string> } = {}) =>
  (await host.dispatchFetch("http://host/", { method: "POST", body: JSON.stringify({ project, ...options }) })).json() as Promise<Planned>;

const push = { name: "push", ref: "refs/heads/main" };

const event = CIInternal.eventFromName("push", { provider: "cloudflare", ref: push.ref });
const dockerfile = ".agents/ci/deploy-host.Dockerfile";
const image = CIInternal.dockerfileImageName(join(repository, dockerfile));

test("this repository's own ci.ts plans in the sandbox, in the image its landed push deploys from", async () => {
  // Outside that image, a landed main push asks for it by the commit's own Dockerfile (host-images.ts).
  const asked = await plan(repository, { event: push });
  assert.equal(asked.refused, undefined);
  assert.equal(asked.planned!.plan.error?.message, new CIInternal.ImageRequiredError(dockerfile, image, "default").message);
  assert.ok(asked.reads.includes(dockerfile), "a changed Dockerfile plans again");
  // In it, the plan has its checks.
  const result = await plan(repository, { event: push, image });
  assert.equal(result.refused, undefined);
  const checks = plannedChecks(result.planned, event)!.map(check => check.stepId);
  assert.ok(checks.includes("check") && checks.includes("deploy host"), checks.join(", "));
  // Only the deploy runs in it: every check comes first, in the default image.
  assert.deepEqual(asked.planned!.imaged, ["deploy host"]);
  assert.deepEqual(checksBeforeImage(result.planned, asked.planned!.imaged!, event).map(check => check.stepId), checks.filter(check => check !== "deploy host"));
});

test("a branch push that skips the step with an image plans its checks in the default image", async () => {
  const branch = { name: "push", ref: "refs/heads/work" };
  const result = await plan(repository, { event: branch });
  assert.equal(result.refused, undefined);
  assert.equal(result.planned!.plan.error, undefined);
  const checks = plannedChecks(result.planned, CIInternal.eventFromName("push", { provider: "cloudflare", ref: branch.ref }))!.map(check => check.stepId);
  assert.ok(checks.includes("check") && !checks.includes("deploy host"), checks.join(", "));
});

test("checks that share the install, which ci.ts doesn't export, are each planned as their own in the merge queue", async () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-shared-install-"));
  try {
    mkdirSync(join(project, ".agents"));
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "shared", private: true, dependencies: {} }));
    writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from 'effect-ci'
function check(name: string, ...commands: ReadonlyArray<string>) {
  return CI.step(name, function* () {
    const workspace = yield* CI.workspace
    for (const command of commands) yield* workspace.exec(command)
  })
}
export const typecheck = check('typecheck', 'vp run typecheck')
export const deadCode = check('dead code', 'pnpm generate', 'vp run dead-code')
export const build = check('build', 'vp run build')
const checks = CI.all([typecheck, deadCode, build])
export default CI.on(['Push', 'PullRequest', 'MergeQueue'], () => checks)
`);
    const queue = { name: "merge_group", ref: `refs/effect-ci/queue/main/${"a".repeat(40)}` };
    const result = await plan(project, { event: queue });
    assert.equal(result.refused, undefined);
    assert.ok(JSON.stringify(result.planned).includes('"id":"install"'), "they share an install");
    const checks = plannedChecks(result.planned, CIInternal.eventFromName(queue.name, { provider: "cloudflare", ref: queue.ref }));
    assert.deepEqual(checks?.map(({ stepId, target, after }) => [stepId, target, after]),
      [["typecheck", "typecheck", []], ["dead code", "deadCode", []], ["build", "build", []]]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

/** The CLI's own plan of `root`, as a host's Container makes it after the install. */
const cliPlan = (root: string, goals: ReadonlyArray<string>, image?: string) => {
  const { stdout, stderr } = spawnSync(process.execPath, [join(repository, "packages/cli/src/hosted.ts"), "plan", ...goals, "--format=json"], { cwd: root, encoding: "utf8", maxBuffer: 1e8,
    env: { PATH: process.env.PATH, HOME: tmpdir(), EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_EVENT: push.name, GITHUB_REF: push.ref, EFFECT_CI_FAILED_CHECKS: "[]", ...(image ? { EFFECT_CI_IMAGE: image } : {}) } });
  return { stdout, stderr };
};
/** A copy of one of our Vite+ projects, with the packages its config imports, installed elsewhere here. */
const vitePlusProject = async (project: string) => {
  const root = await realpath(mkdtempSync(join(tmpdir(), "effect-ci-vite-plus-")));
  cpSync(join(repository, project), root, { recursive: true, filter: path => !/\/(node_modules|\.effect-ci|dist)$/.test(path) });
  if (project === "examples/vite-react-cloudflare") for (const [name, from] of Object.entries({ "vite-plus": "examples/walkthrough", "@cloudflare/vite-plugin": "apps/effect-ci", "@vitejs/plugin-react": "apps/effect-ci" })) {
    mkdirSync(dirname(join(root, "node_modules", name)), { recursive: true });
    symlinkSync(await realpath(join(repository, from, "node_modules", name)), join(root, "node_modules", name));
  } else symlinkSync(join(repository, project, "node_modules"), join(root, "node_modules"));
  return root;
};

for (const project of ["examples/walkthrough", "examples/vite-react-cloudflare"]) test(`${project}, a Vite+ project with no ci.ts, plans in the sandbox as the CLI plans it once installed`, async () => {
  const root = await vitePlusProject(project);
  try {
    // Whatever the config adds to the project's tasks, the scripts a push asks for plan the same.
    const config = readFileSync(join(root, "vite.config.ts"), "utf8");
    for (const text of [config, `const own = (await import("node:fs")).existsSync("package.json");
export default ({ mode }: { mode: string }) => ({ plugins: [{ name: "adds", config: () => ({ run: { tasks: { hooked: { command: "true" } } } }) }],
  run: { tasks: { ...(own ? { codegen: { command: "true" } } : {}), [\`for-\${mode}\`]: { command: "true", dependsOn: ["codegen"] } } } });`]) {
      writeFileSync(join(root, "vite.config.ts"), text);
      const sandboxed = await plan(root, { event: push, cwd: root });
      assert.equal(sandboxed.refused, undefined);
      const { stdout, stderr } = cliPlan(root, sandboxed.goals);
      assert.ok(stdout.startsWith("{"), stderr);
      assert.deepEqual(sandboxed.planned!.plan.plan, JSON.parse(stdout).plan);
      assert.deepEqual(plannedChecks(sandboxed.planned, event)!.map(({ stepId }) => stepId).sort(), [...sandboxed.goals].sort());
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a script that starts with others is the same graph in the sandbox and in the CLI", async () => {
  const root = await realpath(mkdtempSync(join(tmpdir(), "effect-ci-script-graph-")));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "graph", scripts: { clean: "rm -rf out", lint: "true", build: "true",
      test: "npm run build && node --test", deploy: "npm run clean && npm run build && cf deploy" } }));
    const both = async (goals: ReadonlyArray<string>) => {
      const sandboxed = await plan(root, { event: push, cwd: root, goals });
      assert.equal(sandboxed.refused, undefined);
      const { stdout, stderr } = cliPlan(root, sandboxed.goals);
      assert.ok(stdout.startsWith("{"), stderr);
      assert.deepEqual(sandboxed.planned!.plan.plan, JSON.parse(stdout).plan);
      const nodes = (sandboxed.planned!.plan.plan as unknown as { nodes: ReadonlyArray<{ id: string; dependencies: ReadonlyArray<string>; commands: ReadonlyArray<{ command: string }> }> }).nodes;
      return { sandboxed, checks: plannedChecks(sandboxed.planned, event)!.map(({ stepId }) => stepId),
        of: (id: string) => { const node = nodes.find(node => node.id === id)!; return [...node.dependencies.filter(id => id !== "install"), ...node.commands.map(({ command }) => `$ ${command}`)]; } };
    };
    const deploy = await both(["deploy"]);
    assert.deepEqual(deploy.of("deploy"), ["build", "clean", "$ cf deploy"]);
    assert.deepEqual(deploy.checks, ["deploy"]);
    // `build` is asked for too, and may be over before `clean` starts.
    assert.deepEqual((await both(["build", "deploy"])).of("deploy"), ["clean", "$ npm run build && cf deploy"]);
    // What a push asks for: `test` builds on its way.
    const usual = await both([]);
    assert.deepEqual(usual.of("test"), ["build", "$ node --test"]);
    assert.deepEqual(usual.checks, ["lint", "test"]);
    writeFileSync(join(root, ".npmrc"), "script-shell=/bin/bash\n");
    const whole = await both(["deploy"]);
    assert.deepEqual(whole.of("deploy"), ["$ npm run deploy"]);
    assert.ok(whole.sandboxed.reads.includes(".npmrc"), "a changed .npmrc plans again");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a Turborepo is one check, planned without its dependencies", async () => {
  const root = await realpath(mkdtempSync(join(tmpdir(), "effect-ci-turborepo-")));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "shop", packageManager: "npm@11.19.0", workspaces: ["packages/*"], devDependencies: { turbo: "2.11.10" }, scripts: { check: "tsc", build: "turbo run build" } }));
    writeFileSync(join(root, "turbo.json"), JSON.stringify({ tasks: { build: { dependsOn: ["^build"] }, lint: {}, test: {} } }));
    const sandboxed = await plan(root, { event: push, cwd: root });
    assert.equal(sandboxed.refused, undefined);
    assert.deepEqual(sandboxed.goals, ["check", "lint", "test", "build"]);
    assert.deepEqual(plannedChecks(sandboxed.planned, event)!.map(({ stepId, target, byId }) => [stepId, target, byId]),
      [["check", "check", undefined], ["turbo run lint test build", "lint test build", undefined]]);
    assert.ok(sandboxed.reads.includes("turbo.json"), "a changed turbo.json plans again");
    assert.deepEqual(sandboxed.planned!.plan.plan, JSON.parse(cliPlan(root, sandboxed.goals).stdout).plan);
    // A script of nothing but those is that check too, in its own order.
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "shop", packageManager: "npm@11.19.0", workspaces: ["packages/*"], devDependencies: { turbo: "2.11.10" }, scripts: { lint: "turbo run lint", test: "turbo run test", ci: "npm run lint && npm run test" } }));
    const ordered = await plan(root, { event: push, cwd: root, goals: ["ci", "build"] });
    assert.deepEqual(plannedChecks(ordered.planned, event)!.map(({ stepId, target }) => [stepId, target]), [["turbo run lint build && turbo run test", "ci build"]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** What a push starts for a project, one Container for each check: the plan's own commands, each in a checkout of its own. */
const runChecks = async (root: string, goals: ReadonlyArray<string> = []) => {
  const sandboxed = await plan(root, { event: push, cwd: root, goals });
  // Vite+ says which tasks exist once it is installed, so a Container plans those.
  const planned = sandboxed.refused === undefined ? sandboxed.planned : { plan: JSON.parse(cliPlan(root, goals).stdout) as unknown };
  const work = await realpath(mkdtempSync(join(tmpdir(), "effect-ci-checks-")));
  try {
    const cli = join(work, "bin/effect-ci");
    mkdirSync(dirname(cli));
    writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${join(repository, "packages/cli/src/hosted.ts")}' "$@"\n`);
    // A host installed before a check starts, and node_modules is here already.
    for (const [name, install] of [["pnpm", "install"], ["npm", "ci"]]) writeFileSync(join(work, "bin", name!), `#!/bin/sh\n[ "$1" != ${install} ] || exit 0\nexec '${spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim()}' "$@"\n`);
    for (const name of ["effect-ci", "pnpm", "npm"]) chmodSync(join(work, "bin", name), 0o755);
    const { goalsCommand } = checkCommands({ root: ".", targets: goals, reports: false, trusted: false, event });
    return plannedChecks(planned, event)!.map((check, at) => {
      const cwd = join(work, `${at}`);
      cpSync(root, cwd, { recursive: true, verbatimSymlinks: true });
      const command = goalsCommand([check.target], true, false, [], check);
      const { status, stdout, stderr } = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", env: { PATH: `${dirname(cli)}:${process.env.PATH}`, HOME: work, EFFECT_CI_EVENT: push.name, GITHUB_REF: push.ref } });
      return { command: /\$r run (.*?)(?: --loaded)? --format/.exec(command)![1], status, output: stdout + stderr, ran: [...stdout.matchAll(/\bran-([a-z-]+)/g)].map(([, name]) => name) };
    });
  } finally { rmSync(work, { recursive: true, force: true }); }
};
const say = (name: string) => `node say.mjs ${name}`;
for (const [shape, { scripts, files = {}, goals, checks }] of Object.entries<{ scripts: Record<string, string>; files?: Record<string, string>; goals?: string[]; checks: Record<string, string[]> }>({
  "scripts on their own": { scripts: { lint: say("lint"), test: say("test"), build: say("build"), dev: "exit 1" }, checks: { lint: ["lint"], test: ["test"], build: ["build"] } },
  "a test that builds first": { scripts: { build: say("build"), test: `npm run build && ${say("test")}`, dev: "exit 1" }, checks: { "--step='test' --needs='build'": ["build", "test"] } },
  "a chain of three": { scripts: { lint: say("lint"), build: `npm run lint && ${say("build")}`, test: `npm run build && ${say("test")}` }, checks: { "--step='test' --needs='lint' --needs='build'": ["lint", "build", "test"] } },
  "two that build first": { scripts: { build: say("build"), check: `npm run build && ${say("check")}`, test: `npm run build && ${say("test")}` }, checks: { "--step='check' --needs='build'": ["build", "check"], "--step='test' --needs='build'": ["build", "test"] } },
  // Among all scripts \`build\` may be over before \`clean\` starts; among the ones a push runs, nothing else asks for it.
  "one that cleans up first, beside a deploy script": { scripts: { clean: say("clean"), build: `npm run clean && ${say("build")}`, test: `npm run build && ${say("test")}`, deploy: `npm run clean && npm run build && ${say("deploy")}` }, checks: { "--step='test' --needs='build'": ["clean", "build", "test"] } },
  "a deploy script": { goals: ["deploy"], scripts: { build: say("build"), deploy: `npm run build && ${say("deploy")}` }, checks: { deploy: ["build", "deploy"] } },
  "a deploy script beside what it runs": { goals: ["build", "deploy"], scripts: { build: say("build"), deploy: `npm run build && ${say("deploy")}` }, checks: { "build deploy --step='deploy' --needs='build'": ["build", "deploy"] } },
  "an empty ci.ts": { files: { ".agents/ci.ts": "" }, scripts: { build: say("build"), test: `npm run build && ${say("test")}` }, checks: { "--step='test' --needs='build'": ["build", "test"] } },
})) test(`no ci.ts, ${shape}: every check a push starts runs what was planned`, async () => {
  const root = await realpath(mkdtempSync(join(tmpdir(), "effect-ci-no-workflow-")));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", private: true, scripts }));
    for (const [path, text] of Object.entries({ "say.mjs": "console.log(`ran-${process.argv[2]}`)\n", ...files })) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
    const ran = await runChecks(root, goals);
    for (const { status, output } of ran) assert.equal(status, 0, output);
    assert.deepEqual(Object.fromEntries(ran.map(({ command, ran }) => [command, ran])), checks);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("no ci.ts, Vite+ tasks that depend on others: every check a push starts runs what was planned", async () => {
  const root = await vitePlusProject("examples/walkthrough");
  try {
    writeFileSync(join(root, "say.mjs"), "console.log(`ran-${process.argv[2]}`)\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", private: true, type: "module", devDependencies: { "vite-plus": "*" }, scripts: { build: say("build"), test: `pnpm run build && ${say("test")}` } }));
    // This package.json isn't the lockfile's: in CI, `pnpm run` would look, and install.
    writeFileSync(join(root, "pnpm-workspace.yaml"), "verifyDepsBeforeRun: false\n");
    writeFileSync(join(root, "vite.config.ts"), `export default { run: { tasks: { codegen: { command: "${say("codegen")}", cache: false }, bundle: { command: "${say("bundle")}", dependsOn: ["codegen"], cache: false } } } };`);
    for (const [goals, checks] of [[[], { "--step='test' --needs='build'": ["build", "test"] }], [["bundle"], { bundle: ["codegen", "bundle"] }],
      [["codegen", "bundle"], { "codegen bundle --step='bundle' --needs='codegen'": ["codegen", "bundle"] }]] as const) {
      const ran = await runChecks(root, goals);
      for (const { status, output } of ran) assert.equal(status, 0, output);
      assert.deepEqual(Object.fromEntries(ran.map(({ command, ran }) => [command, ran])), checks);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("no ci.ts, a Turborepo whose scripts add to it: every check a push starts runs what was planned", async () => {
  const root = await realpath(mkdtempSync(join(tmpdir(), "effect-ci-turborepo-")));
  try {
    const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
    const manifest = (scripts: Record<string, string>) => write("package.json", JSON.stringify({ name: "shop", private: true, packageManager: "npm@11.19.0", workspaces: ["packages/*"], devDependencies: { turbo: "2.11.10" }, scripts }));
    write("say.mjs", "console.log(`ran-${process.argv[2]}`)\n");
    write("turbo.json", JSON.stringify({ tasks: { build: { cache: false }, lint: { cache: false } } }));
    write("packages/web/package.json", JSON.stringify({ name: "web", version: "1.0.0", scripts: { build: "node ../../say.mjs web-build", lint: "node ../../say.mjs web-lint" } }));
    manifest({});
    const { status, stderr } = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: root, encoding: "utf8" });
    assert.equal(status, 0, stderr);
    for (const [scripts, goals, checks] of [
      [{ build: "turbo run build", test: `npm run build && ${say("test")}` }, [], { "lint build": ["web-build", "web-lint"], test: ["test", "web-build"] }],
      [{ lint: "turbo run lint", build: `npm run lint && ${say("build")}`, test: `npm run build && ${say("test")}` }, [], { lint: ["web-lint"], "--step='test' --needs='build'": ["build", "test", "web-lint"] }],
      [{ codegen: say("codegen"), check: `npm run codegen && ${say("check")}`, test: `npm run check && ${say("test")}` }, [], { "lint build": ["web-build", "web-lint"], "--step='test' --needs='check'": ["check", "codegen", "test"] }],
      [{ build: "turbo run build", deploy: `npm run build && ${say("deploy")}` }, ["build", "deploy"], { build: ["web-build"], deploy: ["deploy", "web-build"] }],
    ] as const) {
      manifest(scripts);
      const ran = await runChecks(root, goals);
      for (const { status, output } of ran) assert.equal(status, 0, output);
      assert.deepEqual(Object.fromEntries(ran.map(({ command, ran }) => [command, ran.sort()])), checks);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a workflow in ci.mts, ci.js or ci.mjs is never taken for a project without one", async () => {
  for (const extension of ["mts", "js", "mjs"]) {
    const root = await realpath(mkdtempSync(join(tmpdir(), "effect-ci-other-workflow-")));
    try {
      mkdirSync(join(root, ".agents"));
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "other", scripts: { check: "true", dev: "true" } }));
      writeFileSync(join(root, `.agents/ci.${extension}`), `import * as CI from "@effect-ci/ci"\nexport const unit = CI.step("unit", function* () {})\nexport default CI.workflow("ci", function* () { yield* unit })\n`);
      assert.equal((await plan(root, { event: push, cwd: root })).refused, `its workflow is .agents/ci.${extension}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("a Vite+ task is planned in a Container, and a config that fails says so in the check", async () => {
  const tasksOnly = await plan(join(repository, "examples/vite-plus-cache/app"), { event: push, cwd: join(repository, "examples/vite-plus-cache/app") });
  assert.match(tasksOnly.refused!, /asks for a Vite\+ task/);
  const root = await vitePlusProject("examples/walkthrough");
  try {
    assert.match((await plan(root, { event: push, cwd: root, goals: ["codegen"] })).refused!, /asks for a Vite\+ task/);
    for (const [text, said] of [["throw new Error(\"no config today\")", /no config today/], ["export default { run: { tasks: { lint: { command: \"true\" } } } }", /Task lint is defined in both package.json and Vite\+ run.tasks/]] as const) {
      writeFileSync(join(root, "vite.config.ts"), text);
      assert.equal((await plan(root, { event: push, cwd: root })).refused, undefined);
      const { status, stdout, stderr } = spawnSync(process.execPath, [join(repository, "packages/cli/src/hosted.ts"), "run", "lint"], { cwd: root, encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root, EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_HOST_WORKSPACE: "1" } });
      assert.notEqual(status, 0);
      assert.match(stdout + stderr, said);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** A Git repository with this one's own `.agents`, and what each push to it plans. */
const history = () => {
  const repo = mkdtempSync(join(tmpdir(), "effect-ci-plan-history-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  cpSync(join(repository, ".agents"), join(repo, ".agents"), { recursive: true });
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); }
    git("add", "-A"); git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const push = async (revision: string, run: object = { ref: "refs/heads/main" }) =>
    (await host.dispatchFetch("http://host/push", { method: "POST", body: JSON.stringify({ repo, revision, run }) })).json() as Promise<Planned>;
  const version = async (revision: string) => ((await (await host.dispatchFetch("http://host/version", { method: "POST", body: JSON.stringify({ repo, revision }) })).json()) as { version?: string }).version;
  return { repo, commit, push, version, queue: (revision: string) => push(revision, { ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } }),
    dispose: () => rmSync(repo, { recursive: true, force: true }) };
};
const ids = (planned: Planned) => planned.planned!.plan.plan.nodes.map(node => node.id);

test("a commit's effect-ci is read from the commit, not from a checkout", async () => {
  const project = history();
  try {
    const none = project.commit({ "package.json": "{}" });
    const old = project.commit({ "package.json": JSON.stringify({ devDependencies: { "effect-ci": "^0.1.0" } }), "pnpm-lock.yaml": "packages:\n  effect-ci@0.1.5:\n" });
    const next = project.commit({ "pnpm-lock.yaml": "packages:\n  effect-ci@0.1.6:\n" });
    assert.deepEqual(await Promise.all([none, old, next].map(project.version)), [undefined, "0.1.5", "0.1.6"]);
  } finally { project.dispose(); }
});

/** A ci.ts that always runs `build`, and `test` when `more`, which `top` works out as the module loads. */
const withTop = (top: string) => ({ ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
${top}
export const build = CI.step("build", function* () {})
export const test = CI.step("test", function* () {})
export default CI.workflow("x", function* () { yield* build; if (more) yield* test })
` });
/** Plans `files` as one commit, twice: a second plan is as good as the first. */
const planned = async (files: Record<string, string>) => {
  const { commit, push, dispose } = history();
  try {
    const revision = commit(files);
    const [first, second] = [await push(revision), await push(revision)];
    assert.deepEqual([second.refused, second.planned], [first.refused, first.planned]);
    return first;
  } finally { dispose(); }
};

test("a commit that adds a file ci.ts looks for at its top level plans the check it needs, on a branch and in the queue", async () => {
  const { commit, push, queue, dispose } = history();
  try {
    const without = commit(withTop(`import { existsSync } from "node:fs"\nconst more = existsSync("flag" + ".txt")`));
    for (const run of [push, queue]) assert.deepEqual(ids(await run(without)), ["build"]);
    const added = commit({ "flag.txt": "x" });
    for (const run of [push, queue]) assert.deepEqual(ids(await run(added)), ["build", "test"]);
  } finally { dispose(); }
});

test("a merge-queue candidate's plan sees its own commit", async () => {
  const { commit, queue, dispose } = history();
  try {
    const revision = commit({ ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
export default CI.workflow("x", function* () {
  const { ref, raw } = yield* CI.WorkflowEvent
  yield* CI.step(["build", ref!.split("/").pop(), (raw.payload as any).merge_group.head_sha].join(" "), function* () {})
})\n` });
    assert.deepEqual(ids(await queue(revision)), [`build ${revision} ${revision}`]);
  } finally { dispose(); }
});

// `flag.txt` is committed: each finds it, as in a Container.
for (const [name, top] of Object.entries({
  accessSync: `import { accessSync } from "node:fs"\nlet more = true; try { accessSync("flag" + ".txt") } catch { more = false }`,
  "fs.default": `import * as fs from "node:fs"\nlet more = true; try { fs.default.accessSync("flag" + ".txt") } catch { more = false }`,
  promises: `import { promises } from "node:fs"\nconst more = await promises.readFile("flag" + ".txt").then(() => true, () => false)`,
  "fs.promises": `import fs from "node:fs"\nconst more = await fs.promises.stat("flag" + ".txt").then(file => file.isFile(), () => false)`,
  "node:fs/promises": `import { readdir } from "node:fs/promises"\nconst more = (await readdir(".")).includes("flag" + ".txt")`,
  "path.resolve": `import { existsSync } from "node:fs"\nimport { resolve } from "node:path"\nconst more = existsSync(resolve("flag" + ".txt"))`,
  pathToFileURL: `import { existsSync } from "node:fs"\nimport { pathToFileURL } from "node:url"\nconst more = existsSync(pathToFileURL("flag" + ".txt"))`,
  "import.meta": `import { existsSync } from "node:fs"\nconst more = existsSync(import.meta.dirname + "/../flag" + ".txt") && existsSync(new URL("../flag" + ".txt", import.meta.url))`,
  "a comment in an import": `import { existsSync } from /* files */ "node:fs"\nconst more = existsSync("flag" + ".txt")`,
  "an escaped import": `import { existsSync } from "node:\\x66s"\nconst more = existsSync("flag" + ".txt")`,
  "a dynamic import": `const { existsSync } = await import(/* files */ "node:fs")\nconst more = existsSync("flag" + ".txt")`,
  "import text in a string": `const more = 'import x from "zod"'.length === 19 && \`import("zod")\`.length === 13`,
  "a Worker's own globals": `const more = typeof WebSocketPair === "undefined" && typeof caches === "undefined" && typeof HTMLRewriter === "undefined"`,
  "the clock": `const more = new Date().getFullYear() > 2020 && Date.now() > 1.7e12`,
  "a timer and randomness": `await new Promise(done => setTimeout(done, 5))\nconst more = crypto.randomUUID().length === 36 && new Response("x").status === 200`,
  "Effect's Clock": `import * as Clock from "effect/Clock"\nimport * as Effect from "effect/Effect"\nconst more = Effect.runSync(Clock.currentTimeMillis) > 1.7e12 && Effect.runSync(Clock.currentTimeNanos) > 1700000000000000000n`,
  "node:os": `import { existsSync } from "node:fs"\nimport { EOL, tmpdir } from "node:os"\nconst more = EOL === "\\n" && tmpdir() === "/tmp" && existsSync("flag" + ".txt")`,
  "an unset variable": `const more = process.env.DEPLOY_ENV === undefined`,
  "GitHub's variables": `const more = process.env.GITHUB_ACTIONS === undefined && process.env.GITHUB_REF === undefined && process.env.EFFECT_CI_EVENT === undefined`,
  "the constant variables": `const more = process.env.CI === "true" && process.env.TZ === "UTC" && process.env.EFFECT_CI_IMAGE === undefined && process.env.CLOUDFLARE_REGION === undefined`,
  globSync: `import { globSync } from "node:fs"\nconst more = globSync("**/fl?g" + ".txt").includes("flag" + ".txt") && globSync("*").join() === "flag" + ".txt"`,
  "a folder's order": `import { readdirSync } from "node:fs"\nconst more = readdirSync(".").join() === ".agents,.git,flag" + ".txt"`,
  "performance": `const more = performance.timeOrigin > 1.7e12 && performance.now() < 60_000`,
  "a variable it sets": `process.env.X = 1 as never; process.env.Y = undefined\nconst more = process.env.X === "1" && process.env.Y === "undefined"`,
  "node:crypto": `import crypto, { createHash } from "node:crypto"\nconst more = createHash("sha256").update("x").digest("hex").length === 64 && crypto.randomUUID().length === 36 && (await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(1))).byteLength === 32`,
  "node:events": `import { EventEmitter } from "node:events"\nclass Own extends EventEmitter { own() { return true } }\nlet heard = 0; const own = new Own(); own.on("x", () => { heard++ }); own.emit("x")\nconst more = heard === 1 && own.own() && own instanceof EventEmitter`,
  "node:assert and node:util": `import assert from "node:assert/strict"\nimport { inspect, promisify, types } from "node:util"\nassert(true); assert.equal(1, 1); assert.deepEqual({ a: [1] }, { a: [1] })\nconst more = inspect({ a: 1 }) === "{ a: 1 }" && types.isPromise(Promise.resolve()) && typeof promisify(() => {}) === "function"`,
  "the root's Git folder": `import { readdirSync } from "node:fs"\nconst more = readdirSync(".").includes(".git")`,
})) test(`sandbox: ${name} answers as a Container would`, async () => {
  const result = await planned({ ...withTop(top), "flag.txt": "x" });
  assert.equal(result.refused, undefined);
  assert.deepEqual(ids(result), ["build", "test"]);
});

// What a Container would answer and the sandbox can't: refused, though ci.ts catches the error.
for (const [name, body, reason] of [
  ["a command", `(await import("node:child_process")).execSync("git rev-parse HEAD")`, /runs a command as it plans \(execSync git rev-parse HEAD\)/],
  ["a command from the default export", `(await import("node:child_process")).default.spawnSync("git")`, /runs a command as it plans \(spawnSync git\)/],
  ["Git data", `(await import("node:fs")).existsSync(".git/HEAD")`, /reads \.git\/HEAD/],
  ["a path outside the checkout", `(await import("node:fs")).existsSync("/etc/hosts")`, /reads \/etc\/hosts, outside the checkout/],
  ["a temporary file", `(await import("node:fs")).existsSync("/tmp/flag")`, /reads \/tmp\/flag, outside the checkout/],
  ["openSync", `(await import("node:fs")).openSync("flag.txt", "r")`, /calls node:fs openSync/],
  ["createReadStream", `(await import("node:fs")).createReadStream("flag.txt")`, /calls node:fs createReadStream/],
  ["readFile with a callback", `(await import("node:fs")).readFile("flag.txt", () => {})`, /calls node:fs readFile/],
  ["promises.open", `await (await import("node:fs/promises")).open("flag.txt")`, /calls node:fs\/promises open/],
  ["a file's time", `(await import("node:fs")).statSync("flag.txt").mtimeMs`, /reads a file's mtimeMs/],
  ["readdir's options", `(await import("node:fs")).readdirSync(".", { recursive: true })`, /calls readdirSync with recursive/],
  ["getBuiltinModule", `process.getBuiltinModule("node:fs").existsSync("flag.txt")`, /loads node:fs with process\.getBuiltinModule/],
  ["createRequire", `(await import("node:module")).createRequire(import.meta.url)("../flag.json")`, /imports node:module/],
  ["import.meta.resolve", `import.meta.resolve("zod")`, /import\.meta\.resolve/],
  ["a computed import", `await import("node:" + "fs")`, /isn't a plain string/],
  ["fetch", `await fetch("https://example.com")`, /uses the network as it plans \(fetch https:\/\/example\.com\)/],
  ["fetch after an await", `await new Promise(done => setTimeout(done, 5)); await fetch("https://example.com")`, /uses the network/],
  ["a WebSocket", `new WebSocket("wss://example.com")`, /opens a WebSocket/],
  ["node:os", `(await import("node:os")).cpus()`, /asks for its machine \(node:os cpus\)/],
  ["process.version", `process.version`, /reads process\.version/],
  ["a Container's variable", `process.env.HOME`, /reads the environment variable HOME/],
  ["an installed package", `(await import("node:fs")).existsSync("node_modules/zod")`, /reads node_modules\/zod/],
  ["every variable", `({ ...process.env })`, /lists its environment variables/],
  ["navigator", `navigator.userAgent`, /reads navigator/],
  ["two exports in one declaration", `} catch {}\nexport const one = 1, name = 2; try {`, /exports name|name is not defined/],
  ["an export a module doesn't have", `(await import("node:path")).missing`, /uses missing of sdk\/path/],
  ["a hash the Worker lacks", `(await import("node:crypto")).createHash("sha3-256")`, /calls createHash with sha3-256/],
  ["a hash the Worker lacks, from the default export", `(await import("node:crypto")).default.createHash("blake2b512")`, /calls createHash with blake2b512/],
  ["a curve the Worker lacks", `(await import("node:crypto")).createECDH("secp256k1")`, /calls node:crypto createECDH/],
  ["the list of hashes", `(await import("node:crypto")).getHashes()`, /calls node:crypto getHashes/],
  ["an MD5 from Web Crypto", `await crypto.subtle.digest("MD5", new Uint8Array(1))`, /crypto\.subtle\.digest with MD5/],
  ["another Web Crypto call", `await crypto.subtle.generateKey("Ed25519", true, ["sign"])`, /crypto\.subtle\.generateKey/],
  ["a Request the Worker can't make", `new Request("https://example.com", { mode: "cors", cache: "force-cache" })`, /calls Request, which failed/],
  ["the process's arguments", `(await import("node:util")).parseArgs()`, /parseArgs, which failed/],
  ["every hash", `Object.keys(await import("node:crypto"))`, /lists what sdk\/crypto\.js has/],
  ["several files from globSync", `(await import("node:fs")).globSync("flag*")`, /lists files with globSync/],
  ["eval", `(0, eval)("1")`, /makes code from a string/],
  ["new Function", `new Function("return 1")()`, /makes code from a string/],
  ["a function's constructor", `(() => {}).constructor("return 1")()`, /makes code from a string/],
] as const) test(`sandbox: ${name} is refused, even when ci.ts catches it`, async () => {
  const result = await planned({ ...withTop(`let more = true; try { ${body} } catch { more = false }`), "flag.txt": "x", "flag.json": "{}" });
  assert.match(result.refused ?? `planned ${ids(result)}`, reason);
});

test("in a CI.image too, a variable nobody passes on isn't set", async () => {
  const { commit, dispose, repo } = history();
  try {
    commit(withTop(`const more = process.env.DEPLOY_ENV === undefined`));
    assert.equal((await plan(repo, { event: push, image: "image-0123456789ab" })).refused, undefined);
  } finally { dispose(); }
});

test("a project's modules load as in Node: once each, in order, with live bindings", async () => {
  const result = await planned({
    ".agents/ci.ts": `import * as CI from "@effect-ci/ci"
import "./first.ts"
import second, { count, add, type Unused } from "./lib/second.ts"
export * from "./lib/steps.ts"
export * as steps from "./lib/steps.ts"
import * as steps from "./lib/steps.ts"
const { late } = await import("./lib/late.ts")
add(); add()
export const { named, nested: [inner] } = { named: CI.step("named " + count + second, function* () {}), nested: [CI.step("inner " + late + (globalThis as any).order, function* () {})] }
export default CI.workflow("x", function* () { yield* named; yield* inner; yield* steps.a; yield* steps.b })\n`,
    ".agents/first.ts": `(globalThis as any).order = "1"\n`,
    ".agents/lib/second.ts": `(globalThis as any).order += "2"\nexport interface Unused {}\nexport let count = 0\nexport const add = () => { count++ }\nexport default "!"\n`,
    ".agents/lib/steps.ts": `import { step } from "@effect-ci/ci"\nimport { count } from "./second.ts"\n(globalThis as any).order += "3"\nexport const b = step("b", function* () {})\nexport const a = step("a" + count, function* () {})\n`,
    ".agents/lib/late.ts": `(globalThis as any).order += "4"\nexport const late = "late"\n`,
  });
  assert.equal(result.refused, undefined);
  assert.deepEqual(ids(result), ["named 2!", "inner late1234", "a0", "b"]);
  assert.deepEqual(result.planned!.plan.plan.nodes.map(node => node.target), ["named", "inner", "a", "b"]);
});

test("a folder lists in Node's order, not a Git tree's", async () => {
  const result = await planned({ ...withTop(`import { readdirSync } from "node:fs"\nconst more = readdirSync("packages").join() === "ci,ci-foo"`), "packages/ci/a": "", "packages/ci-foo/a": "" });
  assert.deepEqual(ids(result), ["build", "test"]);
});

test("a commit whose .gitattributes changes files as they are checked out is refused", async () => {
  assert.match((await planned({ ...withTop("const more = true"), ".gitattributes": "*.txt text eol=crlf\n" })).refused ?? "planned", /\.gitattributes changes files/);
  assert.deepEqual(ids(await planned({ ...withTop("const more = true"), ".gitattributes": "* text=auto\n*.png binary\n" })), ["build", "test"]);
});

test("an import whose names ci.ts never uses still runs its module", async () => {
  const files = (what: string) => ({ ...withTop(`import { unused } from "./effects.ts"\nconst more = (globalThis as any).effect === true`), ".agents/effects.ts": `${what}\nexport const unused = 1\n` });
  assert.deepEqual(ids(await planned(files("(globalThis as any).effect = true"))), ["build", "test"]);
  assert.match((await planned(files(`try { process.version } catch {}`))).refused ?? "planned", /reads process\.version/);
});

test("a step that uses the network as it plans is refused", async () => {
  const result = await planned({ ".agents/ci.ts": `import * as CI from "@effect-ci/ci"\nimport * as Effect from "effect/Effect"
export const build = CI.step("build", function* () { yield* Effect.promise(() => fetch("https://example.com").catch(() => undefined)) })
export default CI.workflow("x", function* () { yield* build })\n` });
  assert.match(result.refused ?? "planned", /uses the network/);
});

const examples = readdirSync(join(repository, "examples")).filter(name => existsSync(join(repository, "examples", name, ".agents/ci.ts")));
for (const name of examples)
  test(`examples/${name} plans in the sandbox`, async () => {
    const result = await plan(join(repository, "examples", name), { event: push });
    assert.equal(result.refused, undefined);
    // Its CI.image is asked for before it plans; in that image it plans.
    const asked = /CI_IMAGE_REQUIRED: .*"(image-[a-f0-9]+)"/.exec(result.planned!.plan.error?.message ?? "")?.[1];
    const planned = asked ? await plan(join(repository, "examples", name), { event: push, image: asked }) : result;
    assert.equal(planned.planned?.plan.error, undefined);
    // A check's own Container finds its step by the name in this plan, so it has to be the CLI's.
    const { stdout, stderr } = cliPlan(join(repository, "examples", name), planned.goals, asked);
    assert.ok(stdout.startsWith("{"), stderr);
    assert.deepEqual(planned.planned!.plan.plan.nodes.map(({ id }) => id), (JSON.parse(stdout) as { plan: { nodes: ReadonlyArray<{ id: string }> } }).plan.nodes.map(({ id }) => id));
  });

test("the sandbox says which branches have a merge queue, and which are protected", async () => {
  const { commit, push, dispose } = history();
  try {
    const example = readFileSync(new URL("../../../examples/node-npm/.agents/ci/merge-queue.ts", import.meta.url), "utf8");
    const queues = async (text: string) => { const said = await push(commit({ ".agents/ci.ts": text, "package.json": "{}" })) as Planned & { readonly queues?: unknown; readonly protects?: unknown }; assert.equal(said.refused, undefined); return [said.queues, said.protects]; };
    assert.deepEqual(await queues(example), [[{ branches: ["main", "staging"], concurrency: 4 }], ["main", "staging"]]);
    assert.deepEqual(await queues(example.replace(".pipe(CI.provide(queue))", "")), [[], []]);
    assert.deepEqual(await queues(example.replace("CI.provide(queue)", 'CI.provide(CI.protect({ branches: ["staging"] }))')), [[], ["staging"]]);
    // This repository's own host reads its queue from here (.agents/ci.ts).
    const own = Object.fromEntries(["ci.ts", ...readdirSync(new URL("../../../.agents/ci", import.meta.url)).map(name => `ci/${name}`)].filter(name => /\.(ts|Dockerfile)$/.test(name)).map(name => [`.agents/${name}`, readFileSync(new URL(`../../../.agents/${name}`, import.meta.url), "utf8")]));
    const said = await push(commit({ ...own, "package.json": "{}" })) as Planned & { readonly queues?: unknown };
    assert.deepEqual([said.refused, said.queues], [undefined, [{}]]);
  } finally { dispose(); }
});
