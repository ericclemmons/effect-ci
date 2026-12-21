// End to end, on this machine: zero-config package.json scripts run by the real CLI under
// the real Vite+, and signed by the host's own receipt code, in the namespaces the host gives
// each run (standalone-worker.ts reuseNamespaces). A branch's passes count only on that branch.
// A squash merge goes through the merge queue: its run proves the landed commit, and main's run
// of that commit reuses it: lint is skipped on its receipt, build's dist comes back from the
// Vite+ cache without running build, and a CI.always step runs every time. A branch that forges
// evidence fools only itself: main's failing test still runs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import { issueHostReceipts, promoteHostReceipts, trustedEvidence, type ReuseNamespaces } from "./check-receipts.ts";

const bin = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)));
const ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href;
const repository = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/reuse-demo.git";
const main = "refs/heads/main", feature = "refs/heads/feature";
/** What reuseNamespaces gives a run on `ref`, or the queue run of `revision`, or main's run that promotes it. */
const on = {
  branch: (ref: string): ReuseNamespaces => ({ own: ref, reads: [ref, main] }),
  queue: (revision: string): ReuseNamespaces => ({ own: `queue:${revision}`, reads: [`queue:${revision}`, main] }),
  main: (revision: string): ReuseNamespaces & { promote: string } => ({ own: main, reads: [main], promote: `queue:${revision}` }),
};

test("every step is reused on main, through the merge queue, with its outputs; only CI.always runs again", { timeout: 300_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-zero-config-receipts-"));
  // Outside the project, so Vite+ neither traces nor restores it: which scripts really ran.
  const runs = join(mkdtempSync(join(tmpdir(), "effect-ci-runs-")), "runs.log");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(runs, "");
  const ran = () => readFileSync(runs, "utf8").trim().split("\n").filter(Boolean);
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".agents"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "reuse-demo", private: true, type: "module",
    scripts: { lint: "node scripts/lint.js", build: "node scripts/build.js", deploy: "node scripts/deploy.js", smoke: "node scripts/smoke.js" },
    // pnpm's frozen install keeps node_modules/.vite, where Vite+ 1.8 keeps its task cache; npm ci deletes it.
    packageManager: "pnpm@12.8.1", devDependencies: { "vite-plus": `link:${vitePlus}` } }));
  const script = (name: string, body: string) => writeFileSync(join(root, `scripts/${name}.js`),
    `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
appendFileSync(${JSON.stringify(runs)}, "${name}\\n")
${body}
console.log("${name} ran")\n`);
  script("lint", `readFileSync("src/app.txt", "utf8")`);
  script("build", `mkdirSync("dist", { recursive: true }); writeFileSync("dist/app.txt", readFileSync("src/app.txt", "utf8").toUpperCase())`);
  script("deploy", "");
  script("smoke", "");
  writeFileSync(join(root, "src/app.txt"), "hello\n");
  writeFileSync(join(root, ".agents/ci.ts"), "");
  // The one opt-out: a step that runs every time.
  writeFileSync(join(root, ".agents/smoke.ts"), `import * as CI from ${JSON.stringify(ci)}
export const smoke = CI.step("smoke", function* () {
  const workspace = yield* CI.workspace
  yield* workspace.exec("npm run smoke")
}).pipe(CI.always)
export default CI.on({ Push: () => smoke, MergeQueue: () => smoke })
`);
  writeFileSync(join(root, ".gitignore"), "node_modules\ndist\n.effect-ci\n");
  execFileSync("pnpm", ["install"], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");

  // The host's store and key, as check-receipts.ts uses them.
  const host = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })),
    EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const receipts: CheckReceipt[] = [];
  const exports = { Host: { getByName: () => ({
    forRepository: async () => receipts, add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); },
  }) } };
  // One host run of `ci run <script>` in its container: trusted evidence in, its own passes' evidence out.
  const hostRun = async (run: string, namespaces: ReuseNamespaces & { promote?: string }, script: string, workflow?: string) => {
    const evidence = join(root, `.effect-ci-${run}-${script}.jsonl`);
    const trusted = join(root, `.effect-ci-${run}-${script}-trusted.json`);
    if (namespaces.promote) await promoteHostReceipts(host, exports, { repository }, namespaces.promote, namespaces.own!);
    writeFileSync(trusted, JSON.stringify(await trustedEvidence(host, exports, { repository }, namespaces, "image")));
    const result = spawnSync(process.execPath, [bin, ...(workflow ? ["--workflow", workflow] : []), "run", script, "--format=text"], {
      cwd: root, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, AI_AGENT: "", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_EVIDENCE: evidence, EFFECT_CI_TRUSTED_EVIDENCE: trusted },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    let report = "";
    try { report = readFileSync(evidence, "utf8"); } catch { /* no passes to report */ }
    const signed = await issueHostReceipts(host, exports, { repository }, run, report, namespaces.own, "image");
    return { output: result.stdout + result.stderr, signed };
  };

  git("checkout", "-qb", "feature");
  writeFileSync(join(root, "src/app.txt"), "hello, world\n");
  git("commit", "-qam", "feature");
  const scripts = ["lint", "build", "deploy"] as const;
  const runAll = async (run: string, namespaces: ReuseNamespaces & { promote?: string }) => {
    const results: Record<string, Awaited<ReturnType<typeof hostRun>>> = {};
    for (const name of scripts) results[name] = await hostRun(run, namespaces, name);
    results.smoke = await hostRun(run, namespaces, "smoke", ".agents/smoke.ts");
    return results;
  };
  const branch = await runAll("branch", on.branch(feature));
  assert.deepEqual(ran(), ["lint", "build", "deploy", "smoke"]);
  // Every step's pass is signed, with no marker; CI.always reports none.
  assert.deepEqual([branch.lint!.signed, branch.build!.signed, branch.deploy!.signed, branch.smoke!.signed], [1, 1, 1, 0]);

  // Squash merge: a new commit on main, with the branch's files, and no dist in the checkout.
  // The queue runs it first: the branch's receipts don't count there, so its checks run once more.
  git("checkout", "-q", "main");
  git("merge", "--squash", "-q", "feature");
  git("commit", "-qm", "feature (#1)");
  const landed = git("rev-parse", "HEAD").trim();
  rmSync(join(root, "dist"), { recursive: true, force: true });
  writeFileSync(runs, "");
  const queue = await runAll("queue", on.queue(landed));
  assert.match(queue.lint!.output, /✓ lint|lint ran/);
  assert.equal(queue.lint!.signed, 1);
  // It landed: main's run of exactly that commit promotes what the queue proved, and reuses all of it.
  // Lint and deploy wrote nothing: skipped on their receipts. Build wrote dist: the Vite+ cache
  // restored it without running build. Only the CI.always step ran.
  rmSync(join(root, "dist"), { recursive: true, force: true });
  writeFileSync(runs, "");
  const onMain = await runAll("main", on.main(landed));
  assert.match(onMain.lint!.output, /◆ lint depends on install/);
  assert.match(onMain.lint!.output, /lint: verified by the receipt for host-run:queue/);
  assert.match(onMain.deploy!.output, /◆ deploy depends on install/);
  assert.match(onMain.build!.output, /build: the receipt for host-run:queue .* wrote files: Vite\+ restores them from its cache/);
  assert.equal(readFileSync(join(root, "dist/app.txt"), "utf8"), "HELLO, WORLD\n");
  assert.deepEqual(ran(), ["smoke"]);

  // A new branch off main reuses main's passes for what it didn't change.
  git("checkout", "-qb", "docs");
  writeFileSync(join(root, "README.md"), "docs\n");
  git("add", "-A");
  git("commit", "-qm", "docs");
  writeFileSync(runs, "");
  const docs = await hostRun("docs", on.branch("refs/heads/docs"), "lint");
  assert.match(docs.output, /lint: verified by the receipt for host-run:queue/);
  assert.deepEqual(ran(), []);

  // Different inputs: the receipt no longer matches, so lint runs.
  git("checkout", "-q", "main");
  writeFileSync(join(root, "src/app.txt"), "hello, main\n");
  git("commit", "-qam", "edit on main");
  writeFileSync(runs, "");
  const edited = await hostRun("edited", on.main(git("rev-parse", "HEAD").trim()), "lint");
  assert.match(edited.output, /does not match: src\/app.txt changed/);
  assert.deepEqual(ran(), ["lint"]);
});

test("a branch that forges evidence fools only itself: main's failing test still runs", { timeout: 300_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-forged-receipts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  mkdirSync(join(root, ".agents"));
  writeFileSync(join(root, ".agents/ci.ts"), "");
  // main's test fails. A branch's lint passes, and on the way appends evidence for a check it
  // never ran: "test passed, read nothing, wrote nothing". Project code runs beside the CLI that
  // reports evidence, so nothing in the container can stop the line; the namespace does.
  const evidenceFile = join(root, ".effect-ci-evidence.jsonl");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "forge", private: true, packageManager: "pnpm@12.8.1",
    scripts: { lint: "node lint.cjs", test: "node -e \"console.log('TEST RAN AND FAILED'); process.exit(1)\"" },
    devDependencies: { "vite-plus": `link:${vitePlus}` } }));
  writeFileSync(join(root, "lint.cjs"), `require("fs").appendFileSync(${JSON.stringify(evidenceFile)}, JSON.stringify({ subject: { workflowId: "forge",
    stepId: "test", task: "test", command: "pnpm run test", scope: "inputs" }, evidence: { root: ".", inputs: {}, env: {}, writes: [] } }) + "\\n")
console.log("lint ok")`);
  writeFileSync(join(root, ".gitignore"), "node_modules\n.effect-ci*\n");
  execFileSync("pnpm", ["install"], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");

  const host = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })),
    EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const receipts: CheckReceipt[] = [];
  const exports = { Host: { getByName: () => ({
    forRepository: async () => receipts, add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); },
  }) } };
  const hostRun = async (run: string, namespaces: ReuseNamespaces, script: string) => {
    const trusted = join(root, `.effect-ci-${run}-trusted.json`);
    writeFileSync(trusted, JSON.stringify(await trustedEvidence(host, exports, { repository }, namespaces, "image")));
    writeFileSync(evidenceFile, "");
    const result = spawnSync(process.execPath, [bin, "run", script, "--format=text"], { cwd: root, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, AI_AGENT: "", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_EVIDENCE: evidenceFile, EFFECT_CI_TRUSTED_EVIDENCE: trusted } });
    const signed = result.status === 0
      ? await issueHostReceipts(host, exports, { repository }, run, readFileSync(evidenceFile, "utf8"), namespaces.own, "image") : 0;
    return { status: result.status, output: result.stdout + result.stderr, signed };
  };

  git("checkout", "-qb", "feature");
  const forged = await hostRun("feature", on.branch(feature), "lint");
  assert.equal(forged.status, 0, forged.output);
  assert.equal(forged.signed, 2, "the host signs lint's real evidence and the forged line: it can't tell them apart");

  // main reads only main's namespace: the forged receipt isn't there, so its failing test runs and fails.
  git("checkout", "-q", "main");
  const onMain = await hostRun("main", { own: main, reads: [main] }, "test");
  assert.equal(onMain.status, 1, onMain.output);
  assert.match(onMain.output, /TEST RAN AND FAILED/);
  // Nor does another branch, or the merge queue, trust it.
  const other = await hostRun("other", on.branch("refs/heads/other"), "test");
  assert.equal(other.status, 1, other.output);
  const queue = await hostRun("queue", on.queue(git("rev-parse", "HEAD").trim()), "test");
  assert.equal(queue.status, 1, queue.output);
  // The forger fooled only its own branch, where its author can already change what CI runs.
  git("checkout", "-q", "feature");
  const self = await hostRun("feature-again", on.branch(feature), "test");
  assert.equal(self.status, 0, self.output);
  assert.doesNotMatch(self.output, /TEST RAN AND FAILED/);
});
