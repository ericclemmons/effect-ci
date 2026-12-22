// Vite+'s task cache from one push to the next, in the merge queue: the real CLI, Vite+ and tracer run each
// commit in a fresh checkout, with the host's cache protocol, the grants it gives, and its reuse of whole checks.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as Supersede from "@effect-ci/ci/supersede";
import { traceBinary } from "@effect-ci/ci/trace";
import { BranchState, branchSupersede, reusedResult, runSuperseded, untracedCheckMarker, type SupersedeRun } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { namespacedStore, taskCacheGrant, taskCacheRequest, type LandedTaskResults } from "./task-cache.ts";

const bin = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)));
const ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href;

const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};

// A check the host traces runs its tasks: Vite+ uses no cache inside another trace. One with `trace: false` restores them.
for (const traced of [false, true]) test(`from one push to the next, ${traced ? "a traced check runs its Vite+ task" : "a check with `trace: false` restores its Vite+ task"}`, { timeout: 300_000 }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-task-cache-"))), origin = join(base, "origin"), counter = join(base, "ran");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(origin, ".agents"), { recursive: true });
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args],
    { cwd: origin, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (files: Readonly<Record<string, string>>) => { for (const [path, text] of Object.entries(files)) writeFileSync(join(origin, path), text); };
  const commit = (files: Readonly<Record<string, string>>) => { write(files); git("add", "-A"); git("commit", "-qm", "c"); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  write({
    "package.json": JSON.stringify({ name: "pushes", private: true, type: "module", packageManager: "pnpm@12.8.1",
      scripts: { work: "node work.js", all: "vp run --cache work && cat other.txt" }, devDependencies: { "vite-plus": `link:${vitePlus}` } }),
    "vite.config.ts": `import { defineConfig } from "vite-plus"\nexport default defineConfig({})\n`,
    ".gitignore": "node_modules\n.effect-ci*\n",
    "work.js": `import { appendFileSync, readFileSync } from "node:fs"
appendFileSync(${JSON.stringify(counter)}, "x")
if (readFileSync("only-the-task.txt", "utf8") !== "good") { console.error("the task fails"); process.exit(1) }\n`,
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}
export const check = CI.step("check", function* () { yield* (yield* CI.workspace).exec("pnpm run all"${traced ? "" : ", { trace: false }"}) })
export default CI.on({ Push: () => check, MergeQueue: () => check })\n`,
  });
  execFileSync("pnpm", ["install"], { cwd: origin, stdio: "ignore" });

  const bucket = new Map<string, { readonly bytes: Uint8Array; readonly at: number }>(), landed: string[] = [], landings: LandedTaskResults[] = [], objects = new Map<string, BranchState>();
  const namespace = { getByName: (id: string) => objects.get(id) ?? objects.set(id, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(id)! } as unknown as DurableObjectNamespace;
  /** The queue checks `revision`; it lands when it passes. Whether the check ran, its exit, and whether the task itself ran. */
  const push = async (revision: string) => {
    const options: SupersedeRun = { ...branchSupersede({ namespace, repository: "r", ref: undefined, revision, queue: { base: "main" }, landings: async () => landed, defaultBranch: "main",
      environment: "image", tracer: traceBinary()!, changes: async (from, to) => Supersede.commitChanges(origin, from, to) })!, subscribe: async () => async () => {} };
    const root = "/workspace/repository", dir = join(base, "repository");
    const check = { stepId: "check", command: `${traced ? "" : `${untracedCheckMarker} `}${process.execPath} ${bin} run check --format=text`, root, cwd: root, run: revision, commit: revision };
    const ran = () => existsSync(counter) ? readFileSync(counter, "utf8").length : 0, before = ran();
    if (await reusedResult(options, check)) { landed.unshift(revision); return "reused"; }
    rmSync(dir, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", origin, dir]);
    execFileSync("git", ["checkout", "-q", revision], { cwd: dir });
    execFileSync("pnpm", ["install", "--frozen-lockfile"], { cwd: dir, stdio: "ignore" });
    const grant = taskCacheGrant("pushes", `run-${revision}`, { queue: { base: "main" }, main: "refs/heads/main", landings, alone: false });
    const store = namespacedStore({
      get: async (name, until = Infinity) => { const object = bucket.get(name); return object && object.at <= until ? object.bytes : undefined; },
      put: async (name, bytes) => { bucket.set(name, { bytes, at: Date.now() }); } }, grant.writes, grant.reads);
    const server = createServer((request, response) => void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const url = new URL(request.url!, "http://cache.ci");
      const answer = await taskCacheRequest(new Request(url, { method: request.method!, headers: request.headers as Record<string, string>,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }), url.pathname, store, true);
      response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
    })()).listen(0);
    await once(server, "listening");
    const { EFFECT_CI_TRACED: _, ...env } = process.env;
    let output = "";
    const result = await runSuperseded(options, { ...check, interrupt: async () => {},
      execute: async text => {
        const child = spawn("/bin/sh", ["-c", text.replaceAll("/workspace", base)], { cwd: dir, env: { ...env, AI_AGENT: "", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_CHECK: "1",
          VP_REMOTE_CACHE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, VP_REMOTE_CACHE: "read-write" } });
        for (const stream of [child.stdout, child.stderr]) stream.on("data", part => { output += part; });
        const [exitCode] = await once(child, "close");
        return { exitCode: exitCode as number, stdout: output, stderr: "" };
      },
      readFile: async path => { const at = path.startsWith("/") ? path.replace("/workspace", base) : join(dir, path); return existsSync(at) ? readFileSync(at, "utf8").replaceAll(base, "/workspace") : undefined; } });
    server.close();
    if (result.exitCode === 0) { landed.unshift(revision); landings.unshift({ commit: revision, run: `run-${revision}`, closed: Date.now() }); }
    return `exit ${result.exitCode}, task ${ran() === before ? "restored" : "ran"}`;
  };

  const restored = traced ? "ran" : "restored";
  assert.equal(await push(commit({ "only-the-task.txt": "good", "other.txt": "1", "readme.txt": "1" })), "exit 0, task ran");
  assert.equal(await push(commit({ "other.txt": "2" })), `exit 0, task ${restored}`);
  // What a restored task had read isn't in any trace, so its check's pass never counts for another commit.
  assert.equal(await push(commit({ "readme.txt": "2" })), `exit 0, task ${restored}`);
  assert.equal(await push(commit({ "only-the-task.txt": "bad" })), "exit 1, task ran", "a file only the task reads");
  assert.equal(await push(commit({ "only-the-task.txt": "good" })), `exit 0, task ${restored}`, "taking it back");
});
