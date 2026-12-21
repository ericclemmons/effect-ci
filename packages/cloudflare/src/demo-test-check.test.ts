import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  testCommand,
  testFixedInputs,
  testIdentity,
  testInspectCommand,
  testPaths,
  testPolicyDigest,
} from "./demo-test-check.ts";

// Every temporary directory goes, even when a test fails.
const temporaryDirectories: string[] = [];
const temporaryDirectory = (prefix: string) => {
  const directory = mkdtempSync(prefix);
  temporaryDirectories.push(directory);
  return directory;
};
after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const cwd = temporaryDirectory(join(tmpdir(), "demo-test-policy-unit-"));
  for (const path of testPaths) {
    const dest = join(cwd, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(new URL(`../../../test/fixtures/demo/${path}`, import.meta.url)));
  }
  mkdirSync(join(cwd, "node_modules"));
  writeFileSync(join(cwd, "node_modules/dependency.js"), "fixed dependency");
  const inspect = () =>
    JSON.parse(
      execFileSync(
        "/bin/sh",
        ["-c", testInspectCommand.replace("/usr/local/bin/node", `'${process.execPath}'`)],
        { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  return { cwd, inspect };
}
const linux = (v: any) => ({ ...v, platform: "linux", arch: "x64", runtime: "v24.22.0" });
test("trusted inspector reads eligible committed inputs and actual dependency bytes", async () => {
  const f = fixture(),
    before = f.inspect();
  assert.equal(before.files.length, testPaths.length);
  assert.equal(before.dependencyFiles, 1);
  const first = await testIdentity("a".repeat(40), JSON.stringify(linux(before)));
  writeFileSync(join(f.cwd, "node_modules/dependency.js"), "changed");
  const changed = await testIdentity(first.revision, JSON.stringify(linux(f.inspect())));
  assert.notEqual(changed.sourceDigest, first.sourceDigest);
  assert.equal(first.stepId, "test");
  assert.equal(first.command, testCommand);
  assert.equal(first.policyDigest, await testPolicyDigest());
});
test("inspector rejects executable message, changed test/config and extra source files", () => {
  for (const [path, text] of [
    ["src/message.ts", 'export const message = "hi"; throw Error("must not execute");'],
    ["src/message.test.ts", "changed test"],
    ["vite.config.ts", "changed config"],
    ["src/other.test.ts", "another test"],
  ]) {
    const f = fixture();
    writeFileSync(join(f.cwd, path!), text!);
    assert.throws(f.inspect);
  }
});
test("maintenance script changes do not silently enroll a different manifest", () => {
  const f = fixture();
  const manifest = JSON.parse(readFileSync(join(f.cwd, "package.json"), "utf8"));
  manifest.scripts.test = "node --version";
  writeFileSync(join(f.cwd, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  assert.throws(f.inspect, /Changed suite policy/);
});
test("inspector rejects dependency links outside its isolated prepared tree", () => {
  const f = fixture();
  symlinkSync(process.execPath, join(f.cwd, "node_modules/escape"));
  assert.throws(f.inspect);
});
test("generated cache is not a required input, but changed real dependencies are", () => {
  const f = fixture(),
    before = f.inspect();
  mkdirSync(join(f.cwd, "node_modules/.vite/vitest"), { recursive: true });
  writeFileSync(join(f.cwd, "node_modules/.vite/vitest/results.json"), "generated");
  assert.equal(f.inspect().dependencies, before.dependencies);
});

test("dependency executable permissions are part of the identity", () => {
  const f = fixture(),
    path = join(f.cwd, "node_modules/dependency.js");
  chmodSync(path, 0o644);
  const before = f.inspect();
  chmodSync(path, 0o755);
  assert.notEqual(f.inspect().dependencies, before.dependencies);
});

test("unexpected code under cache-like names is still an input", () => {
  for (const directory of [".vite", ".cache"]) {
    const f = fixture(),
      before = f.inspect();
    mkdirSync(join(f.cwd, "node_modules", directory));
    writeFileSync(
      join(f.cwd, "node_modules", directory, "compiled.js"),
      "unexpected executable code",
    );
    assert.notEqual(f.inspect().dependencies, before.dependencies);
  }
});
test("identity rejects altered suite, incomplete runtime and malformed descriptors", async () => {
  const v = linux(fixture().inspect()),
    revision = "a".repeat(40);
  for (const patch of [
    { platform: "darwin" },
    { arch: "arm64" },
    { runtime: "v26.0.0" },
    { dependencies: "claimed" },
    { dependencyFiles: 0 },
    { files: v.files.slice(1) },
  ])
    await assert.rejects(testIdentity(revision, JSON.stringify({ ...v, ...patch })));
  const files = structuredClone(v.files);
  files.find((f: any) => testFixedInputs[f.path]).sha256 = "a".repeat(64);
  await assert.rejects(testIdentity(revision, JSON.stringify({ ...v, files })));
  await assert.rejects(testIdentity("main", JSON.stringify(v)));
  await assert.rejects(testIdentity(revision, "x".repeat(16385)));
});
