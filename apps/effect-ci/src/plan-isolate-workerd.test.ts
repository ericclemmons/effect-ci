// The plan sandbox (plan-isolate.ts) in real workerd (Miniflare's Worker Loader): this repository's
// own .agents/ci.ts and every example must plan there. One that doesn't costs its host a plan
// Container and a checkout on every push (4-9 s, #889), so it fails here instead.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import { plannedChecks } from "./standalone-program.ts";

const require = createRequire(import.meta.url);
const pluginPath = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { Miniflare } = require(require.resolve("miniflare", { paths: [pluginPath] }));
const { build } = require(require.resolve("esbuild", { paths: [pluginPath] }));
const repository = fileURLToPath(new URL("../../../", import.meta.url));

// Reads the project on disk through the test's own service, as the host reads the pushed commit.
const worker = `
import { planInIsolate } from "./plan-isolate.ts";
import { landManifests, manifestScopes, planEvent, workflowManifest } from "./plan-manifest.ts";
const stored = new Map();
const store = { manifest: async (repo, key) => stored.get(repo + key), setManifest: async (repo, key, value) => { stored.set(repo + key, structuredClone(value)); } };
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
    const { repo, revision, run, landed } = await request.json();
    const started = performance.now();
    const manifest = await workflowManifest({ ...plans, loader: env.LOADER, artifacts, store, repo, revision, event: planEvent(run), scopes: main => manifestScopes(run.ref, main) });
    const ms = performance.now() - started;
    if (landed) await landManifests(store, repo, revision, [{ ...plans, event: planEvent(run) }, { ...plans, event: planEvent(landed) }]);
    return Response.json({ ...manifest, ms });
  }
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
type Planned = { planned?: { plan: { plan: { nodes: ReadonlyArray<{ id: string; condition?: unknown }> }; error?: { message: string } }; targets: Record<string, string> };
  goals: ReadonlyArray<string>; reads: ReadonlyArray<string>; dirs: ReadonlyArray<string>; refused?: string; reused?: true; timings?: unknown };
const plan = async (project: string, options: { event?: { name: string; ref?: string }; image?: string } = {}) =>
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
  const checks = plannedChecks(result.planned, [], event)!.map(check => check.stepId);
  assert.ok(checks.includes("check") && checks.includes("deploy host"), checks.join(", "));
});

test("a branch push that skips the step with an image plans its checks in the default image", async () => {
  const branch = { name: "push", ref: "refs/heads/work" };
  const result = await plan(repository, { event: branch });
  assert.equal(result.refused, undefined);
  assert.equal(result.planned!.plan.error, undefined);
  const checks = plannedChecks(result.planned, [], CIInternal.eventFromName("push", { provider: "cloudflare", ref: branch.ref }))!.map(check => check.stepId);
  assert.ok(checks.includes("check") && !checks.includes("deploy host"), checks.join(", "));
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
  const candidate = (revision: string) => ({ ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } });
  const push = async (revision: string, run: object, landed?: object) =>
    (await host.dispatchFetch("http://host/push", { method: "POST", body: JSON.stringify({ repo, revision, run, ...(landed ? { landed } : {}) }) })).json() as Promise<Planned & { ms: number }>;
  return { commit, push, queue: (revision: string) => push(revision, candidate(revision)),
    land: (revision: string) => push(revision, { ref: "refs/heads/main" }, candidate(revision)), dispose: () => rmSync(repo, { recursive: true, force: true }) };
};
const ids = (planned: Planned) => planned.planned!.plan.plan.nodes.map(node => node.id);

// 69710386 → f7fa73c0: only a host source file and a package version changed, and the queue run planned again.
test("a commit that changes nothing a plan read reuses it, in the queue and on main; one that does plans again", async () => {
  const { commit, queue, land, push, dispose } = history();
  try {
    const first = commit({ "apps/effect-ci/src/standalone-program.ts": "1", "packages/effect-ci/package.json": '{"version":"0.1.174"}' });
    assert.equal((await queue(first)).reused, undefined);
    const landed = await land(first);
    assert.equal(landed.reused, undefined, "main's push has its own handler: it never takes the candidate's plan");
    const second = commit({ "apps/effect-ci/src/standalone-program.ts": "2", "packages/effect-ci/package.json": '{"version":"0.1.175"}' });
    const candidate = await queue(second);
    assert.equal(candidate.reused, true);
    assert.ok(ids(candidate).includes("check") && !ids(candidate).includes("deploy host"), "the MergeQueue handler's plan");
    const again = await land(second);
    assert.equal(again.reused, true);
    assert.deepEqual(again.planned, landed.planned);

    // Each thing the plan depends on: the Dockerfile its image is named after, and the ref.
    const third = commit({ [dockerfile]: `${readFileSync(join(repository, dockerfile), "utf8")}\nRUN true\n` });
    assert.equal((await land(third)).reused, undefined, "a changed Dockerfile");
    assert.equal((await push(third, { ref: "refs/heads/release" })).reused, undefined, "another branch's push");
    assert.equal((await push(commit({ "README.md": "x" }), { ref: "refs/heads/release" })).reused, true, "the same branch's next push");
  } finally { dispose(); }
});

test("main never takes the plan of a commit that hasn't landed", async () => {
  const { commit, queue, land, push, dispose } = history();
  try {
    const main = { ref: "refs/heads/main" };
    const unlanded = commit({ "a.txt": "1" });
    await queue(unlanded);
    await push(unlanded, main);
    await push(unlanded, { ref: "refs/heads/feature" });
    const next = commit({ "a.txt": "2" });
    assert.equal((await queue(next)).reused, undefined, "the next candidate");
    assert.equal((await land(next)).reused, undefined, "main's own run");
    assert.equal((await queue(commit({ "a.txt": "3" }))).reused, true, "once it landed");
  } finally { dispose(); }
});

for (const [what, code, reason] of [
  ["runs a command", `import { execSync } from "node:child_process"\ntry { execSync("git rev-parse HEAD") } catch {}`, /runs a command as it plans \(execSync git rev-parse HEAD\)/],
  ["reads Git data", `import { existsSync } from "node:fs"\nexistsSync(".git/HEAD")`, /reads \.git\/HEAD/],
  ["reads outside the checkout", `import { existsSync } from "node:fs"\nexistsSync("/etc/hosts")`, /reads \/etc\/hosts, outside the checkout/],
] as const)
  test(`a ci.ts that ${what} as it plans is refused, never cached`, async () => {
    const { commit, push, dispose } = history();
    try {
      const revision = commit({ ".agents/ci.ts": `import * as CI from "@effect-ci/ci"\n${code}\nexport const build = CI.step("build", function* () {})\nexport default CI.workflow("x", function* () { yield* build })\n` });
      assert.match((await push(revision, { ref: "refs/heads/main" })).refused ?? "planned", reason);
    } finally { dispose(); }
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
  });
