// End to end, on this machine: zero-config package.json scripts run by the real CLI under
// the real Vite+, and signed by the host's own receipt code. After a squash merge, main reuses
// the branch's passes: lint is skipped on its receipt, build's dist comes back from the Vite+
// cache without running build, and a CI.always step runs every time.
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
const ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href;
const repository = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/reuse-demo.git";

test("every step is reused on main with its outputs; only CI.always runs again", { timeout: 300_000 }, async t => {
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
export default CI.workflow("smoke", function* () { yield* smoke })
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
  const exports = { CheckReceipts: { getByName: () => ({
    forRepository: async () => receipts, add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); },
  }) } };
  // One host run of `ci run <script>` in its container: trusted evidence in, its own passes' evidence out.
  const hostRun = async (run: string, script: string, workflow?: string) => {
    const evidence = join(root, `.effect-ci-${run}-${script}.jsonl`);
    const trusted = join(root, `.effect-ci-${run}-${script}-trusted.json`);
    writeFileSync(trusted, JSON.stringify(await trustedEvidence(host, exports, { repository })));
    const result = spawnSync(process.execPath, [bin, ...(workflow ? ["--workflow", workflow] : []), "run", script, "--format=text"], {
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
  const scripts = ["lint", "build", "deploy"] as const;
  const branch: Record<string, Awaited<ReturnType<typeof hostRun>>> = {};
  for (const name of scripts) branch[name] = await hostRun("branch", name);
  branch.smoke = await hostRun("branch", "smoke", ".agents/smoke.ts");
  assert.deepEqual(ran(), ["lint", "build", "deploy", "smoke"]);
  // Every step's pass is signed, with no marker; CI.always reports none.
  assert.deepEqual([branch.lint!.signed, branch.build!.signed, branch.deploy!.signed, branch.smoke!.signed], [1, 1, 1, 0]);

  // Squash merge: a new commit on main, with the branch's files, and no dist in the checkout.
  git("checkout", "-q", "main");
  git("merge", "--squash", "-q", "feature");
  git("commit", "-qm", "feature (#1)");
  rmSync(join(root, "dist"), { recursive: true, force: true });
  writeFileSync(runs, "");
  const main: Record<string, Awaited<ReturnType<typeof hostRun>>> = {};
  for (const name of scripts) main[name] = await hostRun("main", name);
  main.smoke = await hostRun("main", "smoke", ".agents/smoke.ts");
  // Lint and deploy wrote nothing: skipped on their receipts. Build wrote dist: the Vite+ cache
  // restored it without running build. Only the CI.always step ran.
  assert.match(main.lint!.output, /◆ lint depends on install/);
  assert.match(main.lint!.output, /lint: verified by the receipt for host-run:branch/);
  assert.match(main.deploy!.output, /◆ deploy depends on install/);
  assert.match(main.build!.output, /build: the receipt for host-run:branch .* wrote files: Vite\+ restores them from its cache/);
  assert.equal(readFileSync(join(root, "dist/app.txt"), "utf8"), "HELLO, WORLD\n");
  assert.deepEqual(ran(), ["smoke"]);

  // Different inputs: the receipt no longer matches, so lint runs.
  writeFileSync(join(root, "src/app.txt"), "hello, main\n");
  git("commit", "-qam", "edit on main");
  writeFileSync(runs, "");
  const edited = await hostRun("edited", "lint");
  assert.match(edited.output, /does not match: src\/app.txt changed/);
  assert.deepEqual(ran(), ["lint"]);
});
