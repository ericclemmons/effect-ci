import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { chooseDependencies, dependencyDockerfile, dependencyImageName, dependencyKey, dependencySlot, landedDependencies, lockedProjects, rememberedSource, setupDependencies, type Dependencies, type DependencyImage,
  type DependencySource } from "./dependency-image.ts";
import { buildCommand, buildProcessesGone, writtenBuildCommand, type IdentifiedImage } from "./host-images.ts";
import { dependencyMarker, dependencyScripts, imageNeeds, projectInstall, standaloneSetup } from "./standalone-program.ts";

const lock = (extra = "") => `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n\n---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\n  'packages/@scope/lib': {}\n\n  packages/app:\n    dependencies:\n      lib:\n        specifier: workspace:*\n        version: link:../@scope/lib\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-${extra}}\n`;
const project = (): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "root", version: "1.0.0", scripts: { prepare: "echo root", test: "node --test" }, devDependencies: { "left-pad": "^1.3.0" } }),
  "pnpm-lock.yaml": lock(), "pnpm-workspace.yaml": "packages: ['packages/**']\n",
  "packages/app/package.json": JSON.stringify({ name: "app", version: "0.1.0", scripts: { postinstall: "echo app" }, dependencies: { lib: "workspace:*" } }),
  "packages/@scope/lib/package.json": JSON.stringify({ name: "lib", version: "0.1.0", scripts: { prepare: "echo lib" } }),
  "packages/app/index.js": "1\n", "patches/left-pad.patch": "one\n",
});

/** Reads `root`'s Git objects as the host reads Artifacts'. */
const gitSource = (root: string): DependencySource => {
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, ...args]);
  return {
    readCommit: async revision => ({ treeHash: git("rev-parse", `${revision}^{tree}`).toString().trim() }),
    readTree: async hash => git("ls-tree", hash).toString().trim().split("\n").map(line => {
      const [meta, name] = line.split("\t") as [string, string];
      return { name, type: ({ "100755": "exec", "120000": "symlink" } as Record<string, string>)[meta.split(" ")[0]!] ?? meta.split(" ")[1]!, hash: meta.split(" ")[2]! };
    }),
    readBlob: async hash => ({ arrayBuffer: async () => new Uint8Array(git("cat-file", "blob", hash)).buffer }),
  };
};

/** The key of a commit holding `files`, read from a real Git repository as the host reads Artifacts. */
const keyOf = async (files: Record<string, string>, base?: IdentifiedImage, links: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-dependencies-"));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  try {
    for (const [path, content] of Object.entries(files)) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), content); }
    for (const [path, target] of Object.entries(links)) symlinkSync(target, join(root, path));
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "c");
    return await dependencyKey(gitSource(root), "HEAD", "1.0.0", base);
  } finally { rmSync(root, { recursive: true, force: true }); }
};
const built = async (files: Record<string, string>, base?: IdentifiedImage): Promise<Dependencies> => {
  const result = await keyOf(files, base);
  assert.ok("key" in result, JSON.stringify(result));
  return result;
};
const edit = (path: string, change: (manifest: any) => void) => {
  const files = project();
  const manifest = JSON.parse(files[path]!);
  change(manifest);
  return { ...files, [path]: JSON.stringify(manifest) };
};

test("a folder or file Artifacts doesn't have gives no key, never the key of a commit without it", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-dependencies-"));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).toString().trim();
  try {
    for (const [path, content] of Object.entries({ ...project(), ".npmrc": "strict-peer-dependencies=true\n" })) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), content); }
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "c");
    const source = gitSource(root);
    assert.ok("key" in await dependencyKey(source, "HEAD", "1.0.0"));
    await Promise.all(["", "patches", "packages", ".npmrc", "pnpm-workspace.yaml", "pnpm-lock.yaml"].map(async path => {
      const missing = git("rev-parse", `HEAD:${path}`);
      const result = await dependencyKey({ ...source, readTree: async hash => hash === missing ? null : source.readTree(hash), readBlob: async hash => hash === missing ? null : source.readBlob(hash) }, "HEAD", "1.0.0");
      assert.match("reason" in result ? result.reason : JSON.stringify(result), /^the host couldn't read /, path);
    }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the key changes with everything that shapes an install, and with nothing else", async () => {
  const { key } = await built(project());
  const same = {
    "a source file": { ...project(), "packages/app/index.js": "2\n" },
    "a release's version bump": edit("packages/app/package.json", manifest => { manifest.version = "0.2.0"; }),
    "what an install script does: each check runs it": edit("packages/app/package.json", manifest => { manifest.scripts.postinstall = "echo changed"; }),
    "a script no install runs": edit("package.json", manifest => { manifest.scripts.test = "vitest"; }),
  };
  for (const [name, files] of Object.entries(same)) assert.equal((await built(files)).key, key, name);
  const different = {
    "the lockfile": { ...project(), "pnpm-lock.yaml": lock("changed") },
    "a workspace manifest's dependencies": edit("packages/app/package.json", manifest => { manifest.dependencies.other = "1"; }),
    "another install script": edit("packages/app/package.json", manifest => { manifest.scripts.prepare = "echo new"; }),
    "the package manager's version": edit("package.json", manifest => { manifest.packageManager = "pnpm@11.0.0"; }),
    "a field this code doesn't know": edit("package.json", manifest => { manifest.somethingNew = true; }),
    "pnpm's settings": { ...project(), "pnpm-workspace.yaml": "packages: ['packages/**']\nnodeLinker: hoisted\n" },
    ".npmrc": { ...project(), ".npmrc": "node-linker=hoisted\n" },
    "a workspace project's .npmrc": { ...project(), "packages/app/.npmrc": "save-exact=true\n" },
    "a patch": { ...project(), "patches/left-pad.patch": "two\n" },
    "how the checkout writes files": { ...project(), ".gitattributes": "*.patch text eol=crlf\n" },
    "how it writes a folder's files": { ...project(), "packages/app/.gitattributes": "* text eol=crlf\n" },
    "a workspace program": { ...edit("packages/app/package.json", manifest => { manifest.bin = "./cli.js"; }), "packages/app/cli.js": "#!/usr/bin/env node\n" },
  };
  for (const [name, files] of Object.entries(different)) assert.notEqual((await built(files)).key, key, name);
});

test("a workspace package the lockfile doesn't have gets no image: its locked install fails, and so must the check", async () => {
  const added = { "packages/new/package.json": JSON.stringify({ name: "new", version: "1.0.0" }) };
  const workspaces = (yaml: string) => ({ ...project(), "pnpm-workspace.yaml": yaml });
  for (const yaml of ["packages: ['packages/**']\n", "packages:\n  - 'packages/*'\n", "packages:\n- packages/*\n- '!**/test/**'\n", "packages:\n  - \"packages/*\" # ours\nnodeLinker: hoisted\n", "packages: [ 'apps/*', 'packages/{app,new}' ]\n",
    "packages:\n  - packages/new\n", "packages:\n  - '*/*'\n", "packages:\n  - **\n", "{ packages: ['packages/*'] }\n"])
    assert.notEqual((await built({ ...workspaces(yaml), ...added })).key, (await built(workspaces(yaml))).key, yaml);
  // Not where the workspace looks: a fixture changes nothing.
  assert.equal((await built({ ...workspaces("packages: ['packages/*']\n"), "test/fixture/package.json": "{}" })).key, (await built(workspaces("packages: ['packages/*']\n"))).key);
  assert.equal((await built({ ...workspaces("allowBuilds:\n  esbuild: true\n"), ...added })).key, (await built(workspaces("allowBuilds:\n  esbuild: true\n"))).key);
  const npm = (workspaces: unknown, version = "1.0.0", more = {}) => ({ "package.json": JSON.stringify({ name: "root", workspaces }), "packages/a/package.json": JSON.stringify({ name: "a", version }),
    "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "packages/a": {} } }), ...more });
  for (const list of [["packages/*"], { packages: ["./packages/*"] }]) assert.notEqual((await built(npm(list, "1.0.0", added))).key, (await built(npm(list))).key);
  // npm links a package only at the version another one asks for.
  assert.notEqual((await built(npm(["packages/*"], "2.0.0"))).key, (await built(npm(["packages/*"]))).key);
});

test("a project whose lockfile may not be the one its checks install from gets no image", async () => {
  const npmLock = { "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }) };
  assert.deepEqual(await keyOf({ ...project(), ...npmLock }), { reason: "it has two lockfiles (pnpm-lock.yaml, package-lock.json)" });
  assert.deepEqual(await keyOf(edit("package.json", manifest => { manifest.packageManager = "npm@11.6.0"; })), { reason: "its package.json names npm, and its lockfile is pnpm-lock.yaml" });
  assert.deepEqual(await keyOf({ "package.json": JSON.stringify({ devEngines: { packageManager: { name: "pnpm" } } }), ...npmLock }), { reason: "its package.json names pnpm, and its lockfile is package-lock.json" });
});

test("a project whose install needs a credential, or another package manager, is never baked: it says why", async () => {
  for (const npmrc of ["//npm.example.com/:_authToken=${NPM_TOKEN}\n", "//npm.example.com/:_authToken=abc123\n", "//x/:_password=abc\n", "registry=https://user:pass@npm.example.com/\n"])
    for (const path of [".npmrc", "packages/app/.npmrc"]) {
      const result = await keyOf({ ...project(), [path]: npmrc });
      assert.match("reason" in result ? result.reason : "", /registry credential/, `${path} ${npmrc}`);
      assert.doesNotMatch(JSON.stringify(result), /abc123|user:pass/);
    }
  // Installs whose result depends on more than the key can hold.
  for (const [files, reason] of [
    [{ ...project(), ".pnpmfile.cjs": "module.exports = {}\n" }, /pnpmfile/],
    [{ ...project(), "pnpm-workspace.yaml": "packages: ['packages/**']\npnpmfile: tools/hooks.cjs\n" }, /pnpmfile/],
    [{ ...project(), "packages/app/binding.gyp": "{}" }, /native code/],
    [{ "package.json": "{}", "package-lock.json": JSON.stringify({ lockfileVersion: 1, dependencies: { puppeteer: { version: "24.0.0" } } }) }, /npm 6 or older/],
    [{ ...project(), "pnpm-workspace.yaml": "packages: ['packages/**']\nignoreScripts: true\n" }, /ignore-scripts/],
    [{ ...project(), ".npmrc": "ignore-scripts=true\n" }, /ignore-scripts/],
    [{ ...project(), "pnpm-workspace.yaml": "packages: ['packages/**']\nsharedWorkspaceLockfile: false\n" }, /lockfile each/],
    [{ ...project(), "pnpm-workspace.yaml": "packages: ['packages/**']\nmodulesDir: deps\n" }, /outside node_modules/],
    [{ ...project(), "pnpm-workspace.yaml": "packages: ['packages/**']\nnodeLinker: pnp\n" }, /outside node_modules/],
    [{ ...project(), ".npmrc": "node-linker=pnp\n" }, /outside node_modules/],
    [{ ...project(), "pnpm-lock.yaml": `${lock()}\n  '@prisma/client@6.0.0':\n    resolution: {integrity: sha512-x}\n` }, /Prisma/],
    [{ ...project(), "pnpm-lock.yaml": `${lock()}\n  dep@file:packages/app:\n    resolution: {directory: packages/app, type: directory}\n` }, /installed as a copy/],
    [{ ...project(), "pnpm-lock.yaml": `${lock()}\n  dep@file:vendor/dep:\n    resolution: {directory: vendor/dep, type: directory}\n` }, /isn't in the commit/],
    [{ ...project(), "pnpm-lock.yaml": `${lock()}\n  dep@file:../dep:\n    resolution: {directory: ../dep, type: directory}\n` }, /outside the repository/],
    [{ ...project(), "pnpm-lock.yaml": lock().replace("link:../@scope/lib", "link:../../vendor/lib") }, /links a folder that is no workspace project/],
    [{ ...project(), "pnpm-lock.yaml": `${lock()}\n  dep@file:x:\n    resolution:\n      directory: x\n      type: directory\n` }, /isn't readable/],
  ] as const) { const result = await keyOf(files); assert.match("reason" in result ? result.reason : "baked", reason); }
  // A dependency's install script may read a file the image build isn't given (Puppeteer's .puppeteerrc.cjs).
  const allows = (yaml: string) => ({ ...project(), "pnpm-workspace.yaml": `packages: ['packages/**']\n${yaml}` });
  for (const [files, reason] of [
    [allows("allowBuilds:\n  esbuild: true\n  puppeteer: true\n"), /puppeteer's install script/],
    [allows("onlyBuiltDependencies:\n- esbuild\n- 'puppeteer'\n"), /puppeteer's install script/],
    [allows("allowBuilds: { puppeteer: true }\n"), /doesn't read/],
    [allows("onlyBuiltDependencies: [puppeteer]\n"), /doesn't read/],
    [allows("dangerouslyAllowAllBuilds: true\n"), /doesn't read/],
    [allows("neverBuiltDependencies:\n  - esbuild\n"), /doesn't read/],
    [allows("configDependencies:\n  '@pnpm/plugin-trusted-deps': 0.1.0+sha512-x\n"), /doesn't read/],
    [{ ...project(), ".npmrc": "dangerously-allow-all-builds=true\n" }, /doesn't read/],
    [edit("package.json", manifest => { manifest.pnpm = { onlyBuiltDependencies: ["puppeteer"] }; }), /puppeteer's install script/],
    [edit("package.json", manifest => { manifest.packageManager = "pnpm@9.15.0"; }), /before version 10/],
  ] as const) { const result = await keyOf(files); assert.match("reason" in result ? result.reason : "baked", reason); }
  await built(allows("allowBuilds:\n  # a comment\n  esbuild: true\n  '@swc/core@1.2.3': true\n  puppeteer: false\ncatalog:\n  x: 1\n"));
  // Better Auth and Drizzle name Prisma as an optional peer: only one that is installed counts.
  await built({ ...project(), "pnpm-lock.yaml": `${lock()}\n  better-auth@1.7.30:\n    resolution: {integrity: sha512-x}\n    peerDependencies:\n      '@prisma/client': ^7.0.0\n    peerDependenciesMeta:\n      '@prisma/client':\n        optional: true\n` });
  const npmLocked = (packages: object) => keyOf({ "package.json": "{}", "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }, null, 2) });
  assert.ok("key" in await npmLocked({ "node_modules/better-auth": { version: "1.7.30", peerDependencies: { "@prisma/client": "^7.0.0" }, peerDependenciesMeta: { "@prisma/client": { optional: true } } } }));
  for (const installed of [{ "node_modules/@prisma/client": { version: "7.0.0" } }, { "node_modules/a/node_modules/@prisma/client": { version: "7.0.0" } }, { "node_modules/db": { name: "@prisma/client", version: "7.0.0" } }]) {
    const result = await npmLocked(installed);
    assert.match("reason" in result ? result.reason : `baked ${JSON.stringify(installed)}`, /Prisma/);
  }
  // nx's script is known by version: the older ones run the project's own plugins.
  const nx = (...versions: ReadonlyArray<string>) => ({ ...allows("allowBuilds:\n  nx: true\n"), "pnpm-lock.yaml": `${lock()}\n${versions.map(version => `  nx@${version}:\n    resolution: {integrity: sha512-x}\n`).join("\n")}` });
  for (const version of ["21.3.8", "23.2.1", "24.1.1"]) await built(nx(version));
  for (const versions of [["20.8.4"], ["21.3.7"], ["24.1.2"], ["23.2.1-beta.0"], ["https://example.com/nx.tgz"], ["23.2.1", "19.8.4"]]) {
    const result = await keyOf(nx(...versions));
    assert.match("reason" in result ? result.reason : `baked ${versions}`, /nx's install script/);
  }
  const { "packages/app/package.json": _manifest, ...unreadable } = project();
  const behindLink = await keyOf(unreadable);
  assert.match("reason" in behindLink ? behindLink.reason : "baked", /package.json isn't readable/);
  const linked = await keyOf({ ...project(), "config/npmrc": "save-exact=true\n" }, undefined, { ".npmrc": "config/npmrc" });
  assert.match("reason" in linked ? linked.reason : "baked", /symbolic link/);
  const { "pnpm-lock.yaml": _, ...rest } = project();
  const npm = { ...rest, "package-lock.json": JSON.stringify({ packages: { "": {}, "packages/app": {} } }), "packages/app/cli.js": "#!/usr/bin/env node\n",
    "packages/app/package.json": JSON.stringify({ name: "app", bin: "./cli.js" }) };
  const locks = (path: string, version?: string) => keyOf({ ...npm, "packages/app/package.json": JSON.stringify({ name: "app" }),
    "package-lock.json": JSON.stringify({ packages: { "": { hasInstallScript: true }, "packages/app": {}, [path]: { hasInstallScript: true, version } } }) });
  assert.deepEqual(await locks("node_modules/puppeteer"), { reason: "puppeteer's install script may read the project's own files" });
  assert.ok("key" in await locks("packages/app/node_modules/@swc/core"));
  assert.ok("key" in await locks("node_modules/nx", "23.2.1"));
  assert.deepEqual(await locks("node_modules/nx", "20.8.4"), { reason: "nx's install script may read the project's own files" });
  const program = await keyOf(npm);
  assert.match("reason" in program ? program.reason : "baked", /isn't committed as executable/);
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
  const name = await dependencyImageName("app", dependencies);
  const { key } = dependencies;
  const choose = (current: DependencyImage | undefined, landed: boolean) =>
    chooseDependencies({ repo: "app", limit: 10_000, landed: async () => landed, key: async () => dependencies, current: async () => current });
  // An unlanded branch: never builds, installs, and says why.
  const branch = await choose(undefined, false);
  assert.equal(branch.build, undefined);
  assert.equal(branch.imageRef, undefined);
  assert.match(branch.reason!, /one is built when they land/);
  const landed = await choose(undefined, true);
  assert.equal(landed.build?.name, name);
  assert.match(landed.reason!, /this run started its build/);
  assert.deepEqual(await choose({ image: { name, ref: "ref-a", key } }, false), { key, imageRef: "ref-a" });
  assert.deepEqual(await choose({ image: { name, ref: "ref-a", key } }, true), { key, imageRef: "ref-a" });
  // Another key's image is never used; another repository's is recorded apart, under a name of its own.
  assert.equal((await choose({ image: { name, ref: "old", key: "other" } }, false)).imageRef, undefined);
  assert.notEqual(await dependencyImageName("other", dependencies), name);
  // A failed build says which run failed; the image in use stays for its own key.
  assert.match((await choose({ image: { name: "x", ref: "old", key: "other" }, failed: { name, run: "dependencies-x", why: "no disk" } }, false)).reason!, /^the image build failed: no disk \(run dependencies-x\)$/);
  assert.equal((await choose({ image: { name, ref: "ref-a", key }, failed: { name: "y", run: "r", why: "no" } }, false)).imageRef, "ref-a");
  // A release that changes only the CLI's own files needs no new image. One with other dependencies does: a landed
  // run builds it, and every run uses the one there is until then.
  assert.equal(await dependencyImageName("app", { ...dependencies, cliVersion: "2.0.0" } as Dependencies), name);
  const older = await dependencyImageName("app", dependencies, { effect: "0.0.1" });
  assert.notEqual(older, name);
  assert.deepEqual(await choose({ image: { name: older, ref: "ref-a", key } }, false), { key, imageRef: "ref-a" });
  assert.deepEqual(await choose({ image: { name: older, ref: "ref-a", key } }, true), { key, imageRef: "ref-a", build: { name, dependencies } });
});

test("a landed commit's run starts from what its queue run did, so the passes that landed it count", () => {
  const ready = { key: "k", imageRef: "new" }, before = { key: "k", imageRef: "old" };
  assert.deepEqual(landedDependencies(ready, undefined), ready, "it never queued");
  assert.deepEqual(landedDependencies(ready, ready), ready);
  assert.deepEqual(landedDependencies(ready, before), before);
  assert.equal(landedDependencies(ready, { reason: "none yet" }).imageRef, undefined, "the image became ready in between");
  const build = { name: "dependencies-new", dependencies: {} as Dependencies };
  assert.deepEqual(landedDependencies({ reason: "building", build }, before), { ...before, build }, "and still builds the next one's");
});

test("a CI.image gets an image of its own, on top of that image and never in place of the default one", async () => {
  const base = { image: "image-aaaaaaaaaaaa", path: ".agents/ci/Dockerfile", name: "one" };
  const [plain, own, changed] = [await built(project()), await built(project(), base), await built(project(), { ...base, name: "two" })];
  assert.notEqual(own.key, plain.key);
  // The image's content (image-source.ts) is part of the key. A changed one is recorded where the old one was, so the old one is deleted.
  assert.notEqual(changed.key, own.key);
  assert.equal(dependencySlot("app", base), dependencySlot("app", { ...base, name: "two" }));
  assert.notEqual(dependencySlot("app", base), dependencySlot("app"));
  assert.match(JSON.stringify(await keyOf(project(), { ...base, path: "Dockerfile" })), /built from the repository's root/);
  const dockerfile = dependencyDockerfile(own);
  assert.match(dockerfile, /^FROM effect-ci\/image-aaaaaaaaaaaa\nUSER root\n/);
  // Its Dockerfile is built first, on the same machine, and the leftover-process check still ends the step.
  const command = writtenBuildCommand("dependencies-aaaaaaaaaaaa", dockerfile, own.inputs, base);
  assert.ok(command.startsWith("docker build --platform linux/amd64 --file '.agents/ci/Dockerfile' --tag effect-ci/image-aaaaaaaaaaaa '.agents/ci' || exit $?\n"));
  assert.ok(command.endsWith(buildProcessesGone));
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", command]).status, 0);
});

/** The image's own install and then a check's, both on this machine: a home and a workspace under `root`. */
const local = (root: string, script: string) => script.replaceAll("/workspace", join(root, "workspace")).replaceAll("/home/node", join(root, "home"))
  .replaceAll("/mnt/source", join(root, "source")).replaceAll("sha256sum", "cksum").replaceAll("date +%s%3N", "echo 0").replaceAll("/tmp/lockfile-verified", join(root, "lockfile-verified"));
const write = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), content); }
};

test("with real pnpm: a check in the image gets what its own install would give it, never what an earlier commit left", async () => {
  const cases: Record<string, { base: Record<string, string>; change: Record<string, string>; read: string }> = {
    "a file: directory": { base: { "package.json": JSON.stringify({ name: "r", private: true, dependencies: { dep: "file:vendor/dep" } }), "pnpm-workspace.yaml": "packages: []\n",
      "vendor/dep/package.json": '{"name":"dep","version":"1.0.0","main":"i.js"}', "vendor/dep/i.js": "module.exports='OLD'" }, change: { "vendor/dep/i.js": "module.exports='NEW'" }, read: "require('dep')" },
    "a file an install script runs": { base: { "package.json": JSON.stringify({ name: "r", private: true, scripts: { postinstall: "node scripts/post.js" } }), "pnpm-workspace.yaml": "packages: []\n",
      "scripts/post.js": "const f=require('fs');f.mkdirSync('node_modules/tool',{recursive:true});f.writeFileSync('node_modules/tool/index.js','module.exports=\"OLD\"')" },
      change: { "scripts/post.js": "// nothing" }, read: "(()=>{try{return require('tool')}catch{return 'absent'}})()" },
    "a program an install script builds": { base: { "package.json": JSON.stringify({ name: "r", private: true, dependencies: { a: "workspace:*" } }), "pnpm-workspace.yaml": "packages: [a]\n",
      "a/package.json": JSON.stringify({ name: "a", version: "1.0.0", bin: { tool: "out/t.js" }, scripts: { postinstall: "node build.js" } }),
      "a/build.js": "const f=require('fs');f.mkdirSync('out',{recursive:true});f.writeFileSync('out/t.js','#!/usr/bin/env node\\nconsole.log(1)')" },
      change: { "a/build.js": "const f=require('fs');f.mkdirSync('out',{recursive:true});f.writeFileSync('out/t.js','#!/usr/bin/env node\\nconsole.log(2)')" },
      read: "require('fs').existsSync('node_modules/.bin/tool')&&require('child_process').execFileSync('node_modules/.bin/tool').toString().trim()" },
  };
  for (const [name, { base, change, read }] of Object.entries(cases)) {
    const root = mkdtempSync(join(tmpdir(), "effect-ci-baked-"));
    try {
      const environment = { ...process.env, CI: "true", HOME: join(root, "home"), PNPM_CONFIG_MINIMUM_RELEASE_AGE: "0" };
      const sh = (cwd: string, script: string, env: Record<string, string> = {}) => execFileSync("/bin/sh", ["-c", `${script} 2>&1`], { cwd, encoding: "utf8", env: { ...environment, ...env } });
      const [source, checkout, fresh] = [join(root, "source"), join(root, "workspace/repository"), join(root, "fresh")];
      for (const path of [source, checkout, fresh, join(root, "home/.cache/ms-playwright")]) mkdirSync(path, { recursive: true });
      write(fresh, base);
      sh(fresh, "pnpm install --lockfile-only");
      const committed = { ...base, "pnpm-lock.yaml": readFileSync(join(fresh, "pnpm-lock.yaml"), "utf8") };
      const before = await built(committed), after = await built({ ...committed, ...change });
      // The build's context: the key's inputs.
      write(source, Object.fromEntries(Object.entries(committed).filter(([path]) => before.inputs.some(input => path === input || path.startsWith(`${input}/`)))));
      const install = /DEPENDENCIES_NODE'\n([\s\S]*?)\nDEPENDENCIES_NODE/.exec(dependencyDockerfile(before))![1]!;
      sh(root, `sh -c '${local(root, install).replaceAll("'", "'\\''")}'`);
      assert.deepEqual(execFileSync("find", [".", "-name", "node_modules", "-prune", "-o", "-type", "f", "-print"], { cwd: checkout, encoding: "utf8" }), "", `${name}: only node_modules is left`);
      assert.ok(existsSync(join(root, "home/.cache/ms-playwright")), "what the project's own image had in its cache stays");
      // The next commit's check: its checkout beside the image's node_modules.
      write(checkout, { ...committed, ...change });
      const output = sh(checkout, `sh -c '${local(root, projectInstall("pnpm install --frozen-lockfile")).replaceAll("'", "'\\''")}'`,
        after.key === before.key ? { EFFECT_CI_DEPENDENCY_KEY: after.key } : { EFFECT_CI_DEPENDENCY_REASON: "no image has these dependencies yet" });
      write(fresh, { ...committed, ...change });
      sh(fresh, "pnpm install --frozen-lockfile");
      const value = (cwd: string) => execFileSync(process.execPath, ["-p", read], { cwd, encoding: "utf8" }).trim();
      assert.equal(value(checkout), value(fresh), `${name}: ${output}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("setup builds only the commit the host landed as main", async () => {
  const dependencies = await built(project());
  const name = await dependencyImageName("app", dependencies);
  const keyed: string[] = [];
  const plan = (head: { revision: string; landed: boolean } | undefined, current?: DependencyImage) => setupDependencies({ repo: "app",
    head: async () => head, key: async revision => { keyed.push(revision); return dependencies; }, current: async () => current });
  assert.deepEqual((await plan({ revision: "landed", landed: true })).build, { name, dependencies, revision: "landed" });
  // Nothing landed, or main holds a commit the host never checked: nothing is built, and no key is even computed.
  const first = await plan(undefined);
  assert.equal(first.build, undefined);
  assert.match(first.message, /nothing has landed yet: the first push installs/);
  assert.equal((await plan({ revision: "unchecked", landed: false })).build, undefined);
  assert.deepEqual(keyed, ["landed"]);
  assert.equal((await plan({ revision: "landed", landed: true }, { image: { name, ref: "r", key: dependencies.key } })).build, undefined);
  assert.match((await setupDependencies({ repo: "app", head: async () => ({ revision: "a", landed: true }), key: async () => ({ reason: "no lockfile" }), current: async () => undefined })).message,
    /each check installs: no lockfile/);
});

test("the image's layers get the checkout only as a mount, and no credential; the project's .dockerignore can't hide manifests", async () => {
  const dependencies = await built(project());
  const dockerfile = dependencyDockerfile(dependencies);
  assert.doesNotMatch(dockerfile, /^(COPY|ADD|ARG|ENV) /m);
  assert.match(dockerfile, /RUN --mount=type=bind,source=\.,target=\/mnt\/source/);
  const command = writtenBuildCommand("image-0123456789ab", dockerfile, dependencies.inputs);
  assert.doesNotMatch(command, /REGISTRY|TOKEN|PASSWORD/);
  assert.match(command, /Dockerfile\.dockerignore/);
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", command]).status, 0);
});

test("a commit's key reads only the Git objects it changed since the last key, and is the same key", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-remembered-"));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).toString();
  try {
    git("init", "-q");
    const commit = (files: Record<string, string>) => {
      for (const [path, content] of Object.entries(files)) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), content); }
      git("add", "-A"); git("commit", "-qm", "c", "--allow-empty");
    };
    let stored: string | undefined;
    const keyed = async () => {
      const remembered = rememberedSource(gitSource(root), stored === undefined ? undefined : JSON.parse(stored));
      const [now, whole] = [await dependencyKey(remembered.source, "HEAD", "1.0.0"), await dependencyKey(gitSource(root), "HEAD", "1.0.0")];
      assert.deepEqual(now, whole);
      const kept = remembered.objects();
      stored = kept ?? stored;
      return { key: (now as Dependencies).key, reads: remembered.reads(), kept: kept !== undefined };
    };
    commit(project());
    const first = await keyed();
    assert.ok(first.kept);
    // A file at the root: the commit and its root tree, nothing to keep.
    commit({ "readme.md": "a\n" });
    assert.deepEqual(await keyed(), { key: first.key, reads: 2, kept: false });
    // A source file: the trees on its way too.
    commit({ "packages/app/index.js": "2\n" });
    assert.deepEqual(await keyed(), { key: first.key, reads: 4, kept: true });
    // A manifest: read, and another key.
    commit({ "packages/app/package.json": JSON.stringify({ name: "app", dependencies: { lib: "workspace:*", other: "1" } }) });
    const changed = await keyed();
    assert.notEqual(changed.key, first.key);
    assert.equal(changed.reads, 5);
    assert.ok(first.reads > changed.reads);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an image whose CLI can't start, or is another version, isn't built", () => {
  const root = mkdtempSync(join(tmpdir(), "image-cli-"));
  try {
    // The setup itself runs in Docker only: here, what the build does once it has installed the tools.
    const after = (cliVersion: string) => {
      const dockerfile = dependencyDockerfile({ manager: "pnpm", lockfile: "pnpm-lock.yaml", key: "a", scripts: [], builtPrograms: [], inputs: [], cliVersion } as unknown as Dependencies);
      const setup = /DEPENDENCIES_SETUP'\n([\s\S]*?)\nDEPENDENCIES_SETUP/.exec(dockerfile)![1]!;
      return `set -eu\nnpm=\n${setup.slice(setup.indexOf(standaloneSetup(cliVersion)) + standaloneSetup(cliVersion).length)}`;
    };
    const build = (cliVersion: string, cli: string) => {
      writeFileSync(join(root, "effect-ci"), `#!/bin/sh\n${cli}\n`, { mode: 0o755 });
      return spawnSync("/bin/sh", ["-c", after(cliVersion)], { env: { PATH: `${root}:/usr/bin:/bin` }, encoding: "utf8" });
    };
    const broken = "echo \"Cannot find module 'effect/Effect'\" >&2; exit 1";
    assert.equal(build("1.2.3", "echo 1.2.3").status, 0);
    assert.equal(build("latest", "echo 1.2.3").status, 0);
    for (const version of ["1.2.3", "latest"]) {
      const failed = build(version, broken);
      assert.equal(failed.status, 1, version);
      assert.match(failed.stderr, /Cannot find module[\s\S]*doesn't start in this image/);
    }
    assert.equal(build("1.2.3", "echo 1.2.2").status, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a build whose processes are still alive fails before the push step gets the registry login", () => {
  // Both builds, a project's CI.image too, end with the check.
  for (const command of [buildCommand({ image: "image-0123456789ab", path: "Dockerfile" }), writtenBuildCommand("image-0123456789ab", "FROM x\n", [])])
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
    const command = projectInstall("echo INSTALLED > installed").replaceAll("/workspace", root).replaceAll("date +%s%3N", "echo 0")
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
    // What an earlier install left behind never stands in for one: its scripts read files no key covers.
    assert.equal(run({ EFFECT_CI_DEPENDENCY_REASON: "no lockfile" }).installed, true);
    // A script that fails fails the check, as a failed install does.
    writeFileSync(dependencyScripts.replace("/workspace", root), "set -e\nfalse\n");
    assert.notEqual(run({ EFFECT_CI_DEPENDENCY_KEY: "key-1" }).status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an install runs on the project's Node.js, drops what another one installed, and stops when it can't be had", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-install-node-"));
  try {
    const repository = join(root, "workspace/repository"), bin = join(root, "bin"), home = join(root, "home/.effect-ci-node");
    // The CLI's own file, which installs what `.node-version` names (project-node.test.ts): here, a stand-in for 99.1.0.
    write(root, { "bin/effect-ci": "", "bin/project-node-main.js": `const fs = require("node:fs"), [, , , folder, home] = process.argv
      if (fs.readFileSync(folder + "/.node-version", "utf8") !== "99") { console.error("node: no such version"); process.exit(76) }
      fs.mkdirSync(home + "/99.1.0/bin", { recursive: true }); fs.writeFileSync(home + "/99.1.0/bin/node", "#!/bin/sh\\necho v99.1.0\\n", { mode: 0o755 })
      fs.rmSync(home + "/current", { force: true }); fs.symlinkSync("99.1.0", home + "/current")` });
    write(repository, { ".node-version": "99", "node_modules/addon.node": "built on the host's" });
    chmodSync(join(bin, "effect-ci"), 0o755);
    execFileSync("git", ["init", "-q"], { cwd: repository });
    const run = () => spawnSync("/bin/sh", ["-c", local(root, projectInstall("node --version > installed"))],
      { cwd: repository, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: join(root, "home") } });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(join(repository, "installed"), "utf8"), "v99.1.0\n");
    assert.equal(existsSync(join(repository, "node_modules")), false);
    assert.ok(existsSync(home));
    write(repository, { "node_modules/addon.node": "built on 99.1.0" });
    assert.equal(run().status, 0);
    assert.ok(existsSync(join(repository, "node_modules/addon.node")), "the same Node.js keeps its own");
    write(repository, { ".node-version": "98" });
    rmSync(join(repository, "installed"));
    const none = run();
    assert.equal(none.status, 76);
    assert.equal(none.stderr.match(/no such version/g)?.length, 1, none.stderr);
    assert.equal(existsSync(join(repository, "installed")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("another Node.js drops what was installed, never what the project committed under node_modules", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-committed-modules-"));
  try {
    const repository = join(root, "workspace/repository"), bin = join(root, "bin");
    write(root, { "bin/effect-ci": "", "workspace/.effect-ci-dependencies": "key-1\n", "bin/project-node-main.js": `const fs = require("node:fs"), home = process.argv[4]
      fs.mkdirSync(home + "/99.1.0/bin", { recursive: true }); fs.writeFileSync(home + "/99.1.0/bin/node", "#!/bin/sh\\necho v99.1.0\\n", { mode: 0o755 })
      fs.rmSync(home + "/current", { force: true }); fs.symlinkSync("99.1.0", home + "/current")` });
    chmodSync(join(bin, "effect-ci"), 0o755);
    const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repository, encoding: "utf8" });
    // A check that runs the fixtures it finds would pass without them. `packages/a/node_modules` is a committed link.
    const committed = { "fixtures/a/node_modules/dep/test.js": "throw Error('fails')", "node_modules/own/index.js": "1" };
    write(repository, { ...committed, "packages/a/index.js": "1" });
    symlinkSync("../../fixtures/a/node_modules", join(repository, "packages/a/node_modules"));
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "one");
    for (const env of [{}, { EFFECT_CI_DEPENDENCY_KEY: "key-1" }]) {
      const installed = ["node_modules/addon.node", "fixtures/a/node_modules/other/index.js", "packages/b/node_modules/addon.node"];
      write(repository, Object.fromEntries(installed.map(path => [path, "built on the host's"])));
      // A dependency from Git has a repository of its own.
      git("init", "-q", "node_modules/from-git");
      const { status, stderr } = spawnSync("/bin/sh", ["-c", local(root, projectInstall("node --version > installed"))],
        { cwd: repository, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: join(root, "home"), ...env } });
      assert.equal(status, 0, stderr);
      assert.match(stderr, /installing here/);
      assert.deepEqual([...installed, "node_modules/from-git"].filter(path => existsSync(join(repository, path))), []);
      assert.equal(git("status", "--porcelain"), "?? installed\n");
      rmSync(join(root, "workspace/.effect-ci-installed-node")); rmSync(join(repository, "installed"));
      write(root, { "workspace/.effect-ci-dependencies": "key-1\n" });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a run that gave up on a slow read has no image and starts no build, and its landing agrees with it", async () => {
  const image = { name: "dependencies-a", ref: "ref-a", key: "a" };
  const queued = await chooseDependencies({ repo: "app", limit: 5, landed: async () => true, key: () => new Promise(() => {}), current: async () => ({ image }) });
  assert.deepEqual(queued, { reason: "the host took too long to read the commit's dependencies" });
  assert.equal(landedDependencies({ key: "a", imageRef: "ref-a" }, queued).imageRef, undefined);
});

test("an image no check can run in fails its setup with one line that says what it lacks", () => {
  const setup = (...tools: ReadonlyArray<string>) => {
    const bin = mkdtempSync(join(tmpdir(), "effect-ci-needs-"));
    try {
      // `id` answers for root, and for `node` only when the image has that user.
      const user = tools.includes("root") ? 0 : 1000;
      for (const tool of tools.filter(tool => tool !== "root" && tool !== "user")) writeFileSync(join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(bin, "id"), `#!/bin/sh\n[ "$1" = -u ] && { echo ${user}; exit; }\nexit ${tools.includes("user") ? 0 : 1}\n`, { mode: 0o755 });
      const { status, stderr } = spawnSync("/bin/sh", ["-c", imageNeeds], { encoding: "utf8", env: { PATH: bin } });
      return status === 0 ? "" : stderr;
    } finally { rmSync(bin, { recursive: true, force: true }); }
  };
  const node = ["node", "npm", "user", "root"];
  assert.equal(setup(...node, "apt-get"), "", "apt installs the rest");
  assert.equal(setup(...node, "git", "curl", "python3"), "", "nothing to install");
  assert.equal(setup("root", "apt-get"), "this image can't run checks: it lacks Node.js with npm, a user named node. Start its Dockerfile FROM node:24-trixie-slim and end it as root, or add what it lacks.\n");
  assert.match(setup(...node, "curl"), /lacks git, python3\. /);
  assert.match(setup("node", "npm", "user", "apt-get"), /lacks root as its last USER\. /);
});
