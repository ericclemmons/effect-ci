import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { chooseDependencies, dependencyDockerfile, dependencyImageName, dependencyKey, dependencySlot, lockedProjects, setupDependencies, type Dependencies, type DependencyImage,
  type DependencySource } from "./dependency-image.ts";
import { buildCommand, buildProcessesGone, writtenBuildCommand } from "./host-images.ts";
import { dependencyMarker, dependencyScripts, installedSnapshotInstall } from "./standalone-program.ts";

const lock = (extra = "") => `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n\n---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\n  'packages/@scope/lib': {}\n\n  packages/app:\n    dependencies:\n      lib:\n        specifier: workspace:*\n        version: link:../@scope/lib\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-${extra}}\n`;
const project = (): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "root", version: "1.0.0", scripts: { prepare: "echo root", test: "node --test" }, devDependencies: { "left-pad": "^1.3.0" } }),
  "pnpm-lock.yaml": lock(), "pnpm-workspace.yaml": "packages: ['packages/**']\n",
  "packages/app/package.json": JSON.stringify({ name: "app", version: "0.1.0", scripts: { postinstall: "echo app" }, dependencies: { lib: "workspace:*" } }),
  "packages/@scope/lib/package.json": JSON.stringify({ name: "lib", version: "0.1.0", scripts: { prepare: "echo lib" } }),
  "packages/app/index.js": "1\n", "patches/left-pad.patch": "one\n",
});

/** The key of a commit holding `files`, read from a real Git repository as the host reads Artifacts. */
const keyOf = async (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-dependencies-"));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  try {
    for (const [path, content] of Object.entries(files)) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), content); }
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "c");
    const source: DependencySource = {
      readCommit: async revision => ({ treeHash: git("rev-parse", `${revision}^{tree}`).toString().trim() }),
      readTree: async hash => git("ls-tree", hash).toString().trim().split("\n").map(line => {
        const [meta, name] = line.split("\t") as [string, string];
        return { name, type: meta.split(" ")[1]!, hash: meta.split(" ")[2]! };
      }),
      readBlob: async hash => ({ arrayBuffer: async () => new Uint8Array(git("cat-file", "blob", hash)).buffer }),
    };
    return await dependencyKey(source, "HEAD");
  } finally { rmSync(root, { recursive: true, force: true }); }
};
const built = async (files: Record<string, string>): Promise<Dependencies> => {
  const result = await keyOf(files);
  assert.ok("key" in result, JSON.stringify(result));
  return result;
};
const edit = (path: string, change: (manifest: any) => void) => {
  const files = project();
  const manifest = JSON.parse(files[path]!);
  change(manifest);
  return { ...files, [path]: JSON.stringify(manifest) };
};

test("the key changes with everything that shapes an install, and with nothing else", async () => {
  const { key } = await built(project());
  const same = {
    "a source file": { ...project(), "packages/app/index.js": "2\n" },
    "a release's version bump": edit("packages/app/package.json", manifest => { manifest.version = "0.2.0"; }),
    "a script no install runs": edit("package.json", manifest => { manifest.scripts.test = "vitest"; }),
  };
  for (const [name, files] of Object.entries(same)) assert.equal((await built(files)).key, key, name);
  const different = {
    "the lockfile": { ...project(), "pnpm-lock.yaml": lock("changed") },
    "a workspace manifest's dependencies": edit("packages/app/package.json", manifest => { manifest.dependencies.other = "1"; }),
    "a project's install script": edit("packages/app/package.json", manifest => { manifest.scripts.postinstall = "echo changed"; }),
    "the package manager's version": edit("package.json", manifest => { manifest.packageManager = "pnpm@11.0.0"; }),
    "a field this code doesn't know": edit("package.json", manifest => { manifest.somethingNew = true; }),
    "pnpm's settings": { ...project(), "pnpm-workspace.yaml": "packages: ['packages/**']\nnodeLinker: hoisted\n" },
    ".npmrc": { ...project(), ".npmrc": "node-linker=hoisted\n" },
    "a workspace project's .npmrc": { ...project(), "packages/app/.npmrc": "save-exact=true\n" },
    "a patch": { ...project(), "patches/left-pad.patch": "two\n" },
    "the pnpmfile": { ...project(), ".pnpmfile.cjs": "module.exports = {}\n" },
  };
  for (const [name, files] of Object.entries(different)) assert.notEqual((await built(files)).key, key, name);
});

test("a project whose install needs a credential, or another package manager, is never baked: it says why", async () => {
  for (const npmrc of ["//npm.example.com/:_authToken=${NPM_TOKEN}\n", "//npm.example.com/:_authToken=abc123\n", "//x/:_password=abc\n", "registry=https://user:pass@npm.example.com/\n"])
    for (const path of [".npmrc", "packages/app/.npmrc"]) {
      const result = await keyOf({ ...project(), [path]: npmrc });
      assert.match("reason" in result ? result.reason : "", /registry credential/, `${path} ${npmrc}`);
      assert.doesNotMatch(JSON.stringify(result), /abc123|user:pass/);
    }
  const { "pnpm-lock.yaml": _, ...rest } = project();
  assert.deepEqual(await keyOf({ ...rest, "yarn.lock": "" }), { reason: "yarn projects install in each check" });
  assert.deepEqual(await keyOf(rest), { reason: "no lockfile" });
});

test("a project's own install scripts keep an install's order: dependencies first, the root last", async () => {
  assert.deepEqual((await built(project())).scripts, [{ directory: "packages/@scope/lib", script: "prepare" },
    { directory: "packages/app", script: "postinstall" }, { directory: ".", script: "prepare" }]);
  assert.deepEqual(lockedProjects("npm", JSON.stringify({ packages: { "": {}, "packages/a": {}, "node_modules/b": {}, "packages/a/node_modules/c": {} } })), [".", "packages/a"]);
});

test("only a landed commit builds an image, and a run uses only its own repository's image of its own key", async () => {
  const dependencies = await built(project());
  const name = await dependencyImageName("app", dependencies.key);
  const choose = (current: DependencyImage | undefined, landed: boolean, repo = "app") =>
    chooseDependencies({ repo, landed: async () => landed, key: async () => dependencies, current: async () => current });
  // An unlanded branch: never builds, installs, and says why.
  const branch = await choose(undefined, false);
  assert.equal(branch.build, undefined);
  assert.equal(branch.imageRef, undefined);
  assert.match(branch.reason!, /one is built when they land/);
  const landed = await choose(undefined, true);
  assert.equal(landed.build?.name, name);
  assert.match(landed.reason!, /this run started its build/);
  assert.deepEqual(await choose({ image: { name, ref: "ref-a" } }, false), { key: dependencies.key, imageRef: "ref-a" });
  assert.deepEqual(await choose({ image: { name, ref: "ref-a" } }, true), { key: dependencies.key, imageRef: "ref-a" });
  // Another key's image, or another repository's with this very key, is never used.
  assert.equal((await choose({ image: { name: "image-000000000000", ref: "old" } }, false)).imageRef, undefined);
  assert.equal((await choose({ image: { name, ref: "ref-a" } }, false, "other")).imageRef, undefined);
  // A failed build says which run failed; the image in use stays for its own key.
  assert.match((await choose({ image: { name: "image-000000000000", ref: "old" }, failed: { name, run: "dependencies-x" } }, false)).reason!, /build failed \(run dependencies-x\)/);
  assert.equal((await choose({ image: { name, ref: "ref-a" }, failed: { name: "image-1", run: "r" } }, false)).imageRef, "ref-a");
  // Setup's temporary image: a landed run ignores it and builds main's own.
  const temporary: DependencyImage = { image: { name, ref: "ref-setup", temporary: true } };
  assert.equal((await choose(temporary, false)).imageRef, "ref-setup");
  const first = await choose(temporary, true);
  assert.equal(first.imageRef, undefined);
  assert.equal(first.build?.name, name);
});

test("a CI.image gets an image of its own, on top of that image and never in place of the default one", async () => {
  const dependencies = await built(project());
  const base = { image: "image-aaaaaaaaaaaa", path: ".agents/ci/Dockerfile" };
  const plain = await dependencyImageName("app", dependencies.key);
  const choose = (current: DependencyImage | undefined, own?: typeof base) => chooseDependencies({ repo: "app", ...(own ? { base: own } : {}),
    landed: async () => true, key: async () => dependencies, current: async () => current });
  const { build } = await choose({ image: { name: plain, ref: "default" } }, base);
  assert.ok(build && build.name !== plain);
  assert.deepEqual(build.dependencies.base, base);
  assert.equal((await choose({ image: { name: build.name, ref: "own" } }, base)).imageRef, "own");
  assert.equal((await choose({ image: { name: build.name, ref: "own" } })).imageRef, undefined);
  // A changed Dockerfile is another image, recorded where the old one was, so the old one is deleted.
  assert.ok((await choose({ image: { name: build.name, ref: "own" } }, { ...base, image: "image-bbbbbbbbbbbb" })).build);
  assert.equal(dependencySlot("app", base), dependencySlot("app", { ...base, image: "image-bbbbbbbbbbbb" }));
  assert.notEqual(dependencySlot("app", base), dependencySlot("app"));
  const dockerfile = dependencyDockerfile({ ...build.dependencies, cliVersion: "1.2.3" });
  assert.match(dockerfile, /^FROM effect-ci\/image-aaaaaaaaaaaa\nUSER root\n/);
  // Its Dockerfile is built first, on the same machine, and the leftover-process check still ends the step.
  const command = writtenBuildCommand(build.name, dockerfile, base);
  assert.ok(command.startsWith("docker build --platform linux/amd64 --file '.agents/ci/Dockerfile' --tag effect-ci/image-aaaaaaaaaaaa '.agents/ci' || exit $?\n"));
  assert.ok(command.endsWith(buildProcessesGone));
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", command]).status, 0);
});

test("setup builds the commit the host landed as main; what it pushed only while there is no main, as a temporary image", async () => {
  const dependencies = await built(project());
  const name = await dependencyImageName("app", dependencies.key);
  const keyed: string[] = [];
  const plan = (head: { revision: string; landed: boolean } | undefined, current?: DependencyImage) => setupDependencies({ repo: "app", pushed: "pushed",
    head: async () => head, key: async revision => { keyed.push(revision); return dependencies; }, current: async () => current });
  assert.deepEqual((await plan({ revision: "landed", landed: true })).build, { name, dependencies, revision: "landed", temporary: false });
  assert.deepEqual((await plan(undefined)).build, { name, dependencies, revision: "pushed", temporary: true });
  // Main holds a commit the host never checked: nothing is built, and the pushed commit isn't used instead.
  assert.equal((await plan({ revision: "unchecked", landed: false })).build, undefined);
  assert.deepEqual(keyed, ["landed", "pushed"]);
  assert.equal((await plan({ revision: "landed", landed: true }, { image: { name, ref: "r" } })).build, undefined);
  // Main's own image replaces a temporary one.
  assert.equal((await plan({ revision: "landed", landed: true }, { image: { name, ref: "r", temporary: true } })).build?.temporary, false);
  assert.match((await setupDependencies({ repo: "app", pushed: "p", head: async () => undefined, key: async () => ({ reason: "no lockfile" }), current: async () => undefined })).message,
    /each check installs: no lockfile/);
});

test("the image's layers get the checkout only as a mount, and no credential; the project's .dockerignore can't hide manifests", async () => {
  const dependencies = await built(project());
  const dockerfile = dependencyDockerfile({ ...dependencies, cliVersion: "1.2.3" });
  assert.doesNotMatch(dockerfile, /^(COPY|ADD|ARG|ENV) /m);
  assert.match(dockerfile, /RUN --mount=type=bind,source=\.,target=\/mnt\/source/);
  const command = writtenBuildCommand("image-0123456789ab", dockerfile);
  assert.doesNotMatch(command, /REGISTRY|TOKEN|PASSWORD/);
  assert.match(command, /Dockerfile\.dockerignore/);
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", command]).status, 0);
});

test("a build whose processes are still alive fails before the push step gets the registry login", () => {
  // Both builds, a project's CI.image too, end with the check.
  for (const command of [buildCommand({ image: "image-0123456789ab", path: "Dockerfile" }), writtenBuildCommand("image-0123456789ab", "FROM x\n")])
    assert.ok(command.endsWith(buildProcessesGone));
  const proc = mkdtempSync(join(tmpdir(), "effect-ci-proc-"));
  try {
    const process = (pid: number, namespaces: string) => { mkdirSync(join(proc, String(pid))); writeFileSync(join(proc, String(pid), "status"), `Name:\tx\nNSpid:\t${namespaces}\n`); };
    const check = () => spawnSync("/bin/sh", ["-c", buildProcessesGone.replace("/proc/", `${proc}/`).replace("seq 1 50", "seq 1 2")], { encoding: "utf8" });
    process(1, "1"); process(20, "20");
    assert.equal(check().status, 0);
    process(31, "31\t7");
    const left = check();
    assert.equal(left.status, 1);
    assert.match(left.stderr, /1 processes the image build started are still running/);
  } finally { rmSync(proc, { recursive: true, force: true }); }
});

test("a check in its project's image installs nothing and runs the project's scripts on its own checkout; any other installs and says why", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-install-"));
  try {
    const repository = join(root, "repository");
    mkdirSync(join(repository, "node_modules"), { recursive: true });
    const command = installedSnapshotInstall("echo INSTALLED > installed").replaceAll("/workspace", root).replaceAll("date +%s%3N", "echo 0")
      .replaceAll("sha256sum", "cksum");
    const run = (env: Record<string, string>) => {
      rmSync(join(repository, "installed"), { force: true });
      const result = spawnSync("/bin/sh", ["-c", command], { cwd: repository, encoding: "utf8", env: { PATH: process.env.PATH!, ...env } });
      let installed = false;
      try { installed = readFileSync(join(repository, "installed"), "utf8") !== ""; } catch { /* not installed */ }
      return { status: result.status, stderr: result.stderr, installed };
    };
    writeFileSync(dependencyMarker.replace("/workspace", root), "key-1\n");
    writeFileSync(dependencyScripts.replace("/workspace", root), "set -e\necho from-$(cat source) > generated\n");
    writeFileSync(join(repository, "source"), "this-checkout");
    const hit = run({ EFFECT_CI_DEPENDENCY_KEY: "key-1" });
    assert.deepEqual([hit.status, hit.installed], [0, false], hit.stderr);
    assert.match(hit.stderr, /dependencies: from the project's image, no install/);
    assert.equal(readFileSync(join(repository, "generated"), "utf8"), "from-this-checkout\n");
    // The image is another key's, or never started: an install, and the reason.
    const other = run({ EFFECT_CI_DEPENDENCY_KEY: "key-2" });
    assert.equal(other.installed, true);
    assert.match(other.stderr, /installing here: the project's image didn't start/);
    const none = run({ EFFECT_CI_DEPENDENCY_REASON: "no lockfile" });
    assert.equal(none.installed, true);
    assert.match(none.stderr, /installing here: no lockfile/);
    // A script that fails fails the check, as a failed install does.
    writeFileSync(dependencyScripts.replace("/workspace", root), "set -e\nfalse\n");
    assert.notEqual(run({ EFFECT_CI_DEPENDENCY_KEY: "key-1" }).status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
