// The plan sandbox's node:fs (plan-files.ts) against Node's own, over the same files.
import assert from "node:assert/strict";
import * as real from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import * as sandbox from "./plan-files.ts";

let root = "";
const files = ["a.txt", "b.md", ".hidden", "src/a.ts", "src/b.test.ts", "src/.dot/c.ts", "src/deep/er/d.ts", "packages/x/package.json", "packages/y/package.json"];
before(() => {
  root = real.realpathSync(real.mkdtempSync(join(tmpdir(), "effect-ci-plan-files-")));
  for (const file of files) { real.mkdirSync(dirname(join(root, file)), { recursive: true }); real.writeFileSync(join(root, file), file); }
  // Every path sent, as the host answers them.
  sandbox.provide(root, new Proxy({}, { get: (_, path: string) => {
    const at = join(root, path);
    if (!real.existsSync(at)) return { absent: true };
    return real.statSync(at).isDirectory() ? { dir: real.readdirSync(at) } : { file: new Uint8Array(real.readFileSync(at)) };
  } }));
});
after(() => real.rmSync(root, { recursive: true, force: true }));

const outcome = (run: () => unknown) => { try { return { value: run() }; } catch (error) { return { code: (error as { code?: string }).code }; } };

test("paths answer as in Node", () => {
  for (const path of ["a.txt", "a.txt/", "a.txt/.", "./a.txt", "src", "src/", "missing", "missing/../a.txt", "src/../a.txt", "a.txt/../b.md", "src/deep/../a.ts", ".hidden"]) {
    const at = `${root}/${path}`;
    assert.equal(sandbox.existsSync(at), real.existsSync(at), path);
    assert.equal("value" in outcome(() => sandbox.accessSync(at)), "value" in outcome(() => real.accessSync(at)), path);
    // Node on Linux, as in a Container, resolves the path first; on macOS it doesn't.
    assert.equal(outcome(() => sandbox.realpathSync(at)).value, outcome(() => real.realpathSync(resolve(at))).value, path);
    assert.deepEqual(outcome(() => sandbox.readFileSync(at, "utf8")).value, outcome(() => real.readFileSync(at, "utf8")).value, path);
    assert.equal(sandbox.statSync(at, { throwIfNoEntry: false })?.isDirectory(), outcome(() => real.statSync(at, { throwIfNoEntry: false })?.isDirectory()).value, path);
  }
  assert.deepEqual(outcome(() => sandbox.readFileSync(`${root}/missing`)), { code: "ENOENT" });
  assert.deepEqual(outcome(() => sandbox.readFileSync(`${root}/src`)), { code: "EISDIR" });
});

test("a pattern lists what Node's globSync lists, or is refused", () => {
  for (const pattern of ["*", "*.txt", "**", "**/*", "**/*.ts", "src/*", "src/**", "src/**/*.ts", "*/", "packages/*/package.json", "packages/{x,y}/package.json", "{src,packages}/**",
    "src/[ab]*", ".*", "src/.dot/*", "missing/*", "a.txt", "?.md", "**/package.json", "{a,b}.*", "./src/*", "../*", "+(a|b).*", "src/{a.ts,deep/er}", "src//a.ts", "**/**/a.ts", "a**", "[!a]*", "[^a]*", "{a.txt}", "{1..3}"]) {
    const ours = outcome(() => sandbox.globSync(pattern, { cwd: root }).sort());
    if (!ours.value) { assert.ok(sandbox.takeRefusals().some(reason => reason.includes(pattern)), pattern); continue; }
    assert.deepEqual(ours.value, real.globSync(pattern, { cwd: root }).sort(), pattern);
  }
});

test("node:fs has every call Node has", () => {
  const all = sandbox.default as unknown as Record<string, unknown>;
  for (const name of Object.keys(real)) if (typeof (real as unknown as Record<string, unknown>)[name] === "function") assert.equal(typeof all[name], "function", name);
});
