// End to end, on this machine: zero-config package.json scripts run by the real CLI under
// the real Vite+, and signed by the host's own receipt code. A pass on a branch makes the
// same inputs on main skip, after a squash merge; a deploy script never gets a receipt.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import { issueHostReceipts, trustedEvidence } from "./check-receipts.ts";

const bin = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)));
const repository = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/reuse-demo.git";

test("a zero-config script's pass on a branch is signed, and main skips it; deploy always runs", { timeout: 300_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-zero-config-receipts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".agents"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "reuse-demo", private: true, type: "module",
    scripts: { lint: "node scripts/lint.js", build: "node scripts/build.js", deploy: "node scripts/deploy.js" },
    devDependencies: { "vite-plus": `file:${vitePlus}` } }));
  writeFileSync(join(root, "scripts/lint.js"), `import { readFileSync } from "node:fs"
console.log("lint ran: " + readFileSync("src/app.txt", "utf8").trim())\n`);
  writeFileSync(join(root, "scripts/build.js"), `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
mkdirSync("dist", { recursive: true }); writeFileSync("dist/app.txt", readFileSync("src/app.txt", "utf8").toUpperCase())
console.log("build ran")\n`);
  writeFileSync(join(root, "scripts/deploy.js"), `console.log("deploy ran")\n`);
  writeFileSync(join(root, "src/app.txt"), "hello\n");
  writeFileSync(join(root, ".agents/ci.ts"), "");
  writeFileSync(join(root, ".gitignore"), "node_modules\ndist\n.effect-ci\n");
  execFileSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");

  // The host's store and key, as check-receipts.ts uses them.
  const host = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })),
    EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const receipts: CheckReceipt[] = [];
  const exports = { CheckReceipts: { getByName: () => ({
    forRepository: async () => receipts, add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); },
  }) } };
  // One host run of `ci run <script>` in its container: trusted evidence in, its own passes' evidence out.
  const hostRun = async (run: string, script: string) => {
    const evidence = join(root, `.effect-ci-${run}-${script}.jsonl`);
    const trusted = join(root, `.effect-ci-${run}-${script}-trusted.json`);
    writeFileSync(trusted, JSON.stringify(await trustedEvidence(host, exports, { repository })));
    const result = spawnSync(process.execPath, [bin, "run", script, "--format=text"], {
      cwd: root, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, AI_AGENT: "", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_EVIDENCE: evidence, EFFECT_CI_TRUSTED_EVIDENCE: trusted },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    let report = "";
    try { report = readFileSync(evidence, "utf8"); } catch { /* no passes to report */ }
    const signed = await issueHostReceipts(host, exports, { repository }, run, report);
    return { output: result.stdout + result.stderr, signed };
  };

  git("checkout", "-qb", "feature");
  writeFileSync(join(root, "src/app.txt"), "hello, world\n");
  git("commit", "-qam", "feature");
  const branch = { lint: await hostRun("branch", "lint"), build: await hostRun("branch", "build"), deploy: await hostRun("branch", "deploy") };
  assert.match(branch.lint.output, /lint ran: hello, world/);
  assert.equal(branch.lint.signed, 1);
  assert.equal(branch.build.signed, 1);
  // A deploy-like script is never a check: it reports no evidence, so it gets no receipt.
  assert.match(branch.deploy.output, /deploy ran/);
  assert.equal(branch.deploy.signed, 0);
  assert.deepEqual(receipts.map(receipt => receipt.claim.subject.stepId).sort(), ["build", "lint"]);

  // Squash merge: a new commit on main, with the branch's files.
  git("checkout", "-q", "main");
  git("merge", "--squash", "-q", "feature");
  git("commit", "-qm", "feature (#1)");
  rmSync(join(root, "dist"), { recursive: true, force: true });
  const main = { lint: await hostRun("main", "lint"), build: await hostRun("main", "build"), deploy: await hostRun("main", "deploy") };
  assert.doesNotMatch(main.lint.output, /lint ran/);
  assert.match(main.lint.output, /lint: verified by the receipt for host-run:branch/);
  assert.match(main.lint.output, /◆ lint depends on install/);
  assert.doesNotMatch(main.build.output, /build ran/);
  assert.match(main.deploy.output, /deploy ran/);

  // Different inputs: the receipt no longer matches, so the check runs.
  writeFileSync(join(root, "src/app.txt"), "hello, main\n");
  git("commit", "-qam", "edit on main");
  const edited = await hostRun("edited", "lint");
  assert.match(edited.output, /lint ran: hello, main/);
});
