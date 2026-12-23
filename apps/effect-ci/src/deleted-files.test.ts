// A build that deletes files (its source maps, say) and a deploy after it: the deploy never sees them. Vite+
// saves what a task wrote, not what it deleted, so a replay brings those files back. Each way a host could
// replay one, with the real CLI and Vite+: another Container, a yes to a question, the merge queue's receipt.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as CIInternal from "@effect-ci/ci/internal";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import { issueHostReceipts, reuseNamespacesOf, trustedEvidence } from "./check-receipts.ts";
import { checkoutDirectory } from "./standalone-program.ts";
import { run } from "./standalone-run.test-support.ts";

const bin = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)));
const ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href;
const { VP_REMOTE_CACHE: _mode, VP_REMOTE_CACHE_URL: _url, ...environment } = process.env;

/** A Vite+ project whose `work` script runs `script`, and whose `ship` step prints what it sees. */
const project = (t: { after(done: () => void): void }, script: string, sees = "") => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-deleted-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({
    "package.json": JSON.stringify({ name: "deleted", private: true, type: "module", packageManager: "pnpm@12.8.1", scripts: { work: "node work.js" }, devDependencies: { "vite-plus": `link:${vitePlus}` } }),
    "work.js": `import fs from "node:fs"\nconst app = fs.readFileSync("src/app.txt", "utf8")\n${script}\n`,
    "build.js": `import fs from "node:fs"\nfs.mkdirSync("dist", { recursive: true })\nfs.writeFileSync("dist/app.js", fs.readFileSync("src/app.txt"))\nfs.writeFileSync("dist/app.js.map", "{}")\n`,
    "ship.js": `import fs from "node:fs"\nconsole.log("SEES", ${sees || "0"})\n`,
    // It names its inputs and outputs, so Vite+ saves it inside the host's trace too.
    "vite.config.ts": `export default { run: { tasks: { site: { command: "node build.js && find dist -name '*.map' -delete", cache: { input: ["src/**", "build.js"], output: ["dist/**"] } } } } }\n`,
    "src/app.txt": "app", "src/draft.txt": "draft", "src/tool.sh": "true", ".gitignore": "node_modules\ndist\n.effect-ci*\n",
    ".agents/ci.ts": `import * as CI from ${JSON.stringify(ci)}
export const work = CI.step("work", function* () { return yield* (yield* CI.workspace).exec("pnpm run work") })
export const ship = CI.step("ship", function* () { yield* (yield* work).exec("node ship.js") })
export default CI.on({ Push: () => ship })\n`,
  })) { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); }
  execFileSync("pnpm", ["install"], { cwd: root, stdio: "ignore" });
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one");
  return root;
};

test("no Container gets another's Vite+ results", async () => {
  const repository = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/acme/deleted.git", given: Record<string, string>[] = [];
  const artifacts = { get: async () => ({ info: async () => ({ defaultBranch: "main", remote: repository }), log: async () => [], readCommit: async () => null, readTree: async () => null,
    createToken: async () => ({ plaintext: "read" }), revokeToken: async () => true, [Symbol.dispose]() {} }) };
  await run({ repository }, { environment: { TASK_CACHE: {}, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts },
    onContainer: (_, method, options) => { if (method === "launchCheck") given.push(options[4] as Record<string, string>); } });
  assert.ok(given.some(variables => Object.keys(variables).length > 0), "the project's variables");
  assert.deepEqual(given.flatMap(variables => Object.keys(variables ?? {})).filter(name => /CACHE/.test(name)), []);
});

for (const [answer, what] of [["approved", "after a yes, the build before the question"], ["rejected", "after a no, a build that undoing the deploy runs"]] as const) test(`${what} deletes its maps again`, { timeout: 120_000 }, async t => {
  const root = project(t, "");
  const maps: boolean[] = [];
  const here = (command: string) => spawnSync("sh", ["-c", command.replaceAll(checkoutDirectory, root)], { cwd: root, encoding: "utf8", env: environment });
  let asker: string | undefined;
  const { failure } = await run({}, {
    onApproval: () => answer,
    onLaunch: async ({ stepId, command }) => {
      if (command.startsWith("rm -rf ")) { here(command); return; }
      if (!command.includes("$r run") || (asker ??= stepId) !== stepId) return;
      const built = here("node_modules/.bin/vp run site");
      assert.equal(built.status, 0, built.stdout + built.stderr);
      maps.push(existsSync(join(root, "dist/app.js.map")));
      if (!command.includes(CIInternal.approvedRequestPrefix) && !command.includes(CIInternal.undoVariable))
        return { exitCode: 4, stdout: "", stderr: `${CIInternal.approvalRequestMarker}${JSON.stringify({ stepId, title: "Ship?", summary: "", key: "0123456789abcdef" })}\n${CIInternal.approvalUndoMarker}${JSON.stringify(["release"])}\n` };
    },
  });
  assert.equal(failure === undefined, answer === "approved");
  assert.deepEqual(maps, [false, false], "before the question, and after the answer");
});

/** The merge queue's run of a commit (`passes` times in the same files, as after a question), then main's run of it, which reads the queue's receipts. */
const land = async (root: string, passes = 1) => {
  const host = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })), EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const receipts: CheckReceipt[] = [], main = "refs/heads/main", revision = "a".repeat(40);
  const exports = { Host: { getByName: () => ({ forRepository: async () => receipts, add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); } }) } };
  const repository = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/deleted.git", outputs: string[] = [];
  for (const queue of [true, false]) {
    // Beside the project: its lockfile links Vite+ by a relative path.
    const checkout = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-deleted-run-"))), trusted = `${checkout}-trusted.json`, evidence = `${checkout}-evidence`;
    try {
      execFileSync("git", ["clone", "-q", root, checkout]);
      execFileSync("pnpm", ["install", "--frozen-lockfile"], { cwd: checkout, stdio: "ignore" });
      assert.ok(existsSync(join(checkout, "node_modules/.bin/vp")), "the project's own Vite+");
      const namespaces = reuseNamespacesOf({ trigger: "remote", revision, ref: main, ...(queue ? { queue: { base: "main" } } : {}) }, main, !queue);
      writeFileSync(trusted, JSON.stringify(await trustedEvidence(host, exports, { repository }, namespaces, "image")));
      for (let pass = queue ? passes : 1; pass > 0; pass--) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [bin, "run", "ship", "--format=text"], { cwd: checkout, encoding: "utf8",
        env: { ...environment, AI_AGENT: "", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOST_EVIDENCE: evidence, EFFECT_CI_TRUSTED_EVIDENCE: trusted } });
      assert.equal(status, 0, stdout + stderr);
      if (pass === 1) outputs.push(stdout + stderr);
      }
      await issueHostReceipts(host, exports, { repository }, `run-${queue}`, existsSync(evidence) ? readFileSync(evidence, "utf8") : "", namespaces.own, "image");
    } finally { for (const path of [checkout, trusted, evidence]) rmSync(path, { recursive: true, force: true }); }
  }
  return outputs.map(output => ({ sees: /SEES (\S+)/.exec(output)?.[1], skipped: /work: verified by the receipt/.test(output) }));
};

for (const [what, script, sees] of [
  ["deletes a file", `try { fs.unlinkSync("src/draft.txt") } catch {}`, `!fs.existsSync("src/draft.txt")`],
  ["makes an empty folder", `fs.mkdirSync("uploads")`, `fs.existsSync("uploads")`],
  ["changes a file's mode", `fs.chmodSync("src/tool.sh", 0o755)`, `(fs.statSync("src/tool.sh").mode & 0o100) !== 0`],
] as const) test(`a script that only ${what} runs again when its commit lands`, { timeout: 120_000 }, async t => {
  assert.deepEqual(await land(project(t, script, sees)), [{ sees: "true", skipped: false }, { sees: "true", skipped: false }]);
});

test("a script that only deletes a file runs again when its commit lands, though a second pass found nothing to delete", { timeout: 120_000 }, async t => {
  assert.deepEqual(await land(project(t, `try { fs.unlinkSync("src/draft.txt") } catch {}`, `!fs.existsSync("src/draft.txt")`), 2), [{ sees: "true", skipped: false }, { sees: "true", skipped: false }]);
});

test("a script that leaves the checkout as it was is skipped when its commit lands, temporary files or not", { timeout: 120_000 }, async t => {
  assert.deepEqual(await land(project(t, `fs.mkdirSync("tmp"); fs.writeFileSync("tmp/a", app); fs.rmSync("tmp", { recursive: true })`, "true")),
    [{ sees: "true", skipped: false }, { sees: "true", skipped: true }]);
});
