import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { verifyBuild } from "../.agents/ci/verify-build.ts";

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

const fixture = () => {
  const root = temporaryDirectory(join(tmpdir(), "effect-ci-build-output-"));
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist/index.html"), "<!doctype html><h1>Demo</h1>");
  writeFileSync(join(root, "dist/app.js"), "import './message.js';");
  writeFileSync(join(root, "dist/message.js"), 'export const message = "ready";');
  return root;
};

test("inherited build verification only reads outputs, without artifact/cache metadata", () => {
  const root = fixture();
  const first = verifyBuild(root);
  assert.equal(first.verified, true);
  assert.deepEqual(readdirSync(root), ["dist"]);
  assert.deepEqual(verifyBuild(root), first);
  writeFileSync(join(root, "dist/message.js"), 'export const message = "changed";');
  assert.notEqual(verifyBuild(root).files[2]!.sha256, first.files[2]!.sha256);
  assert.deepEqual(readdirSync(root), ["dist"]);
});

test("missing, empty, symlinked and oversized build outputs reject", () => {
  const missing = temporaryDirectory(join(tmpdir(), "effect-ci-missing-build-"));
  assert.throws(() => verifyBuild(missing));
  const empty = fixture();
  writeFileSync(join(empty, "dist/app.js"), "");
  assert.throws(() => verifyBuild(empty));
  const oversized = fixture();
  writeFileSync(join(oversized, "dist/app.js"), "x".repeat(2 * 1024 * 1024 + 1));
  assert.throws(() => verifyBuild(oversized));
  const link = temporaryDirectory(join(tmpdir(), "effect-ci-linked-build-"));
  symlinkSync(join(fixture(), "dist"), join(link, "dist"));
  assert.throws(() => verifyBuild(link));
});

test("local output verification enforces the deployed publisher's 256KiB per-file and 512KiB site limits", () => {
  const oversized = fixture();
  writeFileSync(join(oversized, "dist/app.js"), "x".repeat(256 * 1024 + 1));
  assert.throws(() => verifyBuild(oversized));
  const total = fixture();
  for (const name of ["index.html", "app.js", "message.js"])
    writeFileSync(join(total, "dist", name), "x".repeat(180 * 1024));
  assert.throws(() => verifyBuild(total));
});
