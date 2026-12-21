// Land A, land B, then land A's files again (a revert): what is live must be A. The real CLI and Vite+
// run each landing in a fresh checkout, with the host's own receipt code, its remote task cache protocol
// and the namespaces the host gives each run. The deploy writes what it shipped outside the checkout.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import { issueHostReceipts, reuseNamespacesOf, trustedEvidence } from "./check-receipts.ts";
import { namespacedStore, taskCacheNamespace, taskCacheRequest } from "./task-cache.ts";

const bin = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)));
const ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href;
const repository = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/rollback.git";
const main = "refs/heads/main";

/** A project whose `script` runs in one step, and a host that lands commits of it on main. */
const project = (t: { after(done: () => void): void }, { script, step, files = {} }:
  { readonly script: string; readonly step: string; readonly files?: Readonly<Record<string, string>> }) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-rollback-"))), origin = join(base, "origin");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(origin, ".agents"), { recursive: true });
  const write = (entries: Readonly<Record<string, string>>) => { for (const [path, text] of Object.entries(entries)) writeFileSync(join(origin, path), text); };
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args],
    { cwd: origin, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  write({
    "package.json": JSON.stringify({ name: "rollback", private: true, type: "module", packageManager: "pnpm@12.8.1",
      scripts: { work: "node work.js", ...(files["generate.js"] ? { postinstall: "node generate.js" } : {}) }, devDependencies: { "vite-plus": `link:${vitePlus}` } }),
    "work.js": script, ".gitignore": "node_modules\ndist\n.effect-ci*\n",
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}
export const work = CI.step("work", function* () { const workspace = yield* CI.workspace; ${step} })
export default CI.on({ Push: () => work })\n`, ...files });
  execFileSync("pnpm", ["install"], { cwd: origin, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  const host = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })), EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const receipts: CheckReceipt[] = [], bucket = new Map<string, Uint8Array>();
  const exports = { Host: { getByName: () => ({ forRepository: async () => receipts, add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); } }) } };
  let runs = 0;
  /** One run of `revision`, as the host starts it: in the merge queue, or on main once it landed. */
  const run = async (revision: string, queue: boolean) => {
    const id = `run-${++runs}`, dir = join(base, "workspace"), trusted = join(base, `${id}-trusted.json`), evidence = join(base, `${id}-evidence`);
    rmSync(dir, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", origin, dir]);
    execFileSync("pnpm", ["install", "--frozen-lockfile"], { cwd: dir, stdio: "ignore" });
    const namespaces = reuseNamespacesOf({ trigger: "remote", revision, ref: queue ? `refs/effect-ci/queue/main/${revision}` : main, ...(queue ? { queue: { base: "main" } } : {}) }, main, !queue);
    const own = taskCacheNamespace("rollback", id);
    const store = namespacedStore({ get: async name => bucket.get(name), put: async (name, bytes) => { bucket.set(name, bytes); } }, own, [own]);
    const server = createServer((request, response) => void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const url = new URL(request.url!, "http://cache.ci");
      const answer = await taskCacheRequest(new Request(url, { method: request.method!, headers: request.headers as Record<string, string>,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }), url.pathname, store, true);
      response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
    })()).listen(0);
    await once(server, "listening");
    writeFileSync(trusted, JSON.stringify(await trustedEvidence(host, exports, { repository }, namespaces, "image")));
    const child = spawn(process.execPath, [bin, "run", "work", "--format=text"], { cwd: dir, env: { ...process.env, AI_AGENT: "",
      EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_EVIDENCE: evidence, EFFECT_CI_TRUSTED_EVIDENCE: trusted, EFFECT_CI_APPROVAL_WORK: "true",
      VP_REMOTE_CACHE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, VP_REMOTE_CACHE: "read-write" } });
    let output = "";
    child.stdout.on("data", text => { output += text; });
    child.stderr.on("data", text => { output += text; });
    const [status] = await once(child, "close");
    server.close();
    if (status === 0) await issueHostReceipts(host, exports, { repository }, id, existsSync(evidence) ? readFileSync(evidence, "utf8") : "", namespaces.own, "image");
    return { status: status as number, output };
  };
  return { base, run, commit: (entries: Readonly<Record<string, string>>) => { write(entries); git("add", "-A"); git("commit", "-qm", "c", "--allow-empty"); return git("rev-parse", "HEAD"); } };
};

for (const approval of [false, true]) for (const writes of [false, true])
  test(`a revert deploys the older files again: ${approval ? "behind an approval" : "no approval"}, a deploy that writes ${writes ? "a file" : "nothing"}`, { timeout: 300_000 }, async t => {
    const live = join(realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-live-"))), "live");
    const { run, commit } = project(t, { files: { "app.txt": "" },
      step: `${approval ? `yield* CI.approval({ title: "Ship it?" }); ` : ""}yield* workspace.exec("pnpm run work")`,
      script: `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
const app = readFileSync("app.txt", "utf8")
appendFileSync(${JSON.stringify(live)}, app)
${writes ? `mkdirSync("dist", { recursive: true }); writeFileSync("dist/app.txt", app)` : ""}\n` });
    for (const app of ["A", "B", "A"]) {
      const { status, output } = await run(commit({ "app.txt": app }), false);
      assert.equal(status, 0, output);
    }
    assert.equal(readFileSync(live, "utf8"), "ABA");
  });

test("a commit that breaks code its install generates fails, though main's older pass read the same files", { timeout: 300_000 }, async t => {
  const { run, commit } = project(t, { step: `yield* workspace.exec("pnpm run work")`,
    files: { "schema.txt": "id email", "generate.js": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
mkdirSync("node_modules/.client", { recursive: true })
writeFileSync("node_modules/.client/index.js", "export const fields = " + JSON.stringify(readFileSync("schema.txt", "utf8").split(" ")))\n` },
    script: `const { fields } = await import("./node_modules/.client/index.js")
if (!fields.includes("email")) { console.error("email is gone"); process.exit(1) }\n` });
  const good = commit({});
  for (const queue of [true, false]) { const { status, output } = await run(good, queue); assert.equal(status, 0, output); }
  const broken = await run(commit({ "schema.txt": "id name" }), true);
  assert.notEqual(broken.status, 0, broken.output);
  assert.match(broken.output, /email is gone/);
});
