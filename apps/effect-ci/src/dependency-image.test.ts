import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { chooseDependencies, commitDependencyKey, contentsOf, dependencyDockerfile, dependencyImageName, dependencyKey, dependencySlot, imageFoundation, setupDependencies, type Dependencies, type DependencyImage,
  type DependencySource } from "./dependency-image.ts";
import { buildCommand, buildProcessesGone, writtenBuildCommand, type IdentifiedImage } from "./host-images.ts";
import { buildFailure } from "./check-failure.ts";
import { lockedInstall } from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import { constantEnvironment, packageCacheEnvironment } from "@effect-ci/ci/internal";
import { traceBinary } from "@effect-ci/ci/trace";
import { checkDownloads, limitHardLinks } from "../../../packages/cloudflare/src/image-install.ts";
import { useImageInstall } from "../../../packages/cloudflare/src/source-checkout.ts";
import { imageNeeds, projectInstall, standaloneSetup } from "./standalone-program.ts";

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

test("the key is the root's lockfile and tool files, read with the commit and its root folder", async () => {
  const { key } = await built(project());
  const changed = async (files: Record<string, string>) => (await built({ ...project(), ...files })).key !== key;
  assert.equal(await changed({ "src/new.ts": "1", "packages/app/index.js": "2\n", "packages/app/package.json": "{}" }), false, "what an install reads there, its trace knows");
  for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", ".node-version", ".nvmrc", "mise.toml", ".mise.toml", ".tool-versions", "patches/left-pad.patch", ".pnpmfile.cjs", ".gitattributes"])
    assert.equal(await changed({ [file]: "{}" }), true, file);
  for (const file of ["package-lock.json", "yarn.lock", "bun.lock"]) assert.ok("key" in await keyOf({ "package.json": "{}", [file]: "" }), file);
  assert.deepEqual(await keyOf({ "package.json": "{}" }), { reason: "no lockfile" });
  assert.deepEqual(await keyOf({ "pnpm-lock.yaml": "" }), { reason: "no package.json at the repository's root" });
  let reads = 0;
  const unread = await dependencyKey({ readCommit: async () => { reads++; return { treeHash: "a".repeat(40) }; }, readTree: async () => { reads++; return null; } }, "HEAD", "1.0.0");
  assert.deepEqual(unread, { reason: "the host couldn't read the commit's root folder" }, "never the key of a commit without them");
  const once: DependencySource = { readCommit: async () => { reads++; return { treeHash: "a".repeat(40) }; }, readTree: async () => { reads++; return [{ name: "package.json", type: "blob", hash: "1" }, { name: "yarn.lock", type: "blob", hash: "2" }]; } };
  reads = 0; await dependencyKey(once, "HEAD", "1.0.0");
  assert.equal(reads, 2);
});

test("a commit's key is read once on a host: for another commit, repository, release or base image it is read again, and so is one that wasn't readable", async () => {
  let opened = 0, closed = 0, readable = false;
  const open = async () => { opened++; return { readCommit: async (revision: string) => readable ? { treeHash: revision } : null,
    readTree: async (hash: string) => [{ name: "package.json", type: "blob", hash: "1" }, { name: "yarn.lock", type: "blob", hash }], [Symbol.dispose]() { closed++; } }; };
  const ask = async (repo = "app", revision = "a", version = "1.0.0", base?: IdentifiedImage) => await commitDependencyKey(repo, open, revision, version, base);
  assert.deepEqual(await ask(), { reason: "the commit isn't readable yet" });
  readable = true;
  const first = await ask();
  assert.ok("key" in first);
  assert.deepEqual(await ask(), first);
  assert.deepEqual([opened, closed], [2, 2], "not read again");
  const other = await ask("app", "b");
  assert.ok("key" in other && other.key !== first.key);
  await ask("other"); await ask("app", "a", "1.0.1");
  const based = await ask("app", "a", "1.0.0", { image: "image-1", path: "ci/Dockerfile", name: "one", inputs: [] } as IdentifiedImage);
  assert.ok("base" in based);
  assert.deepEqual([opened, closed], [6, 6]);
});

test("only a landed commit builds an image, and every run of its repository starts from it", async () => {
  const dependencies = await built(project());
  const name = await dependencyImageName("app", dependencies);
  const { key, made } = dependencies;
  const choose = (current: DependencyImage | undefined, landed: boolean) =>
    chooseDependencies({ repo: "app", limit: 10_000, landed: async () => landed, key: async () => dependencies, current: async () => current });
  // An unlanded branch: never builds, installs, and says why.
  const branch = await choose(undefined, false);
  assert.equal(branch.build, undefined);
  assert.equal(branch.imageRef, undefined);
  assert.match(branch.reason!, /one is built when a commit lands/);
  assert.equal(branch.key, key, "known without an image: what passes here counts in one with the same dependencies");
  const landed = await choose(undefined, true);
  assert.equal(landed.build?.name, name);
  assert.match(landed.reason!, /it is being built since \d\d:\d\d UTC \(dependencies-/);
  const foundation = imageFoundation();
  assert.deepEqual(await choose({ image: { name, ref: "ref-a", key, foundation } }, false), { key, made, imageRef: "ref-a" });
  assert.deepEqual(await choose({ image: { name, ref: "ref-a", key, foundation } }, true), { key, made, imageRef: "ref-a" });
  // Built for another lockfile: it still has downloads. A landing builds the next one meanwhile.
  assert.deepEqual(await choose({ image: { name: "old", ref: "old", key: "other", foundation } }, false), { key, made, imageRef: "old", older: true });
  assert.deepEqual(await choose({ image: { name: "old", ref: "old", key: "other", foundation } }, true), { key, made, imageRef: "old", older: true, build: { name, dependencies } });
  // One that holds its install in another way, or is built on another CI.image, is never used; another repository's has a name of its own.
  assert.equal((await choose({ image: { name, ref: "old", key, foundation: "other" } }, false)).imageRef, undefined);
  // Built before its install had these variables, or had others: the same key, and still not used.
  for (const had of ["", " " + JSON.stringify({ ...constantEnvironment, TZ: "Asia/Tokyo" })]) assert.equal((await choose({ image: { name, ref: "old", key, foundation: foundation.replace(` ${JSON.stringify(constantEnvironment)}`, had) } }, false)).imageRef, undefined);
  assert.notEqual(await contentsOf(["image"], "standard-1"), await contentsOf(["image"], "standard-2"), "another Container size reruns everything");
  assert.notEqual(await dependencyImageName("other", dependencies), name);
  // A failed build says which run failed; the image in use stays.
  assert.match((await choose({ image: { name: "x", ref: "old", key: "other", foundation: "other" }, failed: { name, run: "dependencies-x", why: "no disk" } }, false)).reason!, /^the image build failed: no disk \(run dependencies-x\)$/);
  assert.equal((await choose({ image: { name, ref: "ref-a", key, foundation }, failed: { name: "y", run: "r", why: "no" } }, false)).imageRef, "ref-a");
  // After a release the first landing builds it again, once, and every run uses the one there is until then.
  const older = await dependencyImageName("app", { ...dependencies, setup: standaloneSetup("0.9.0") });
  assert.notEqual(older, name);
  assert.equal(await dependencyImageName("app", { ...dependencies }), name);
  assert.deepEqual(await choose({ image: { name: older, ref: "ref-a", key, foundation } }, false), { key, made, imageRef: "ref-a" });
  assert.deepEqual(await choose({ image: { name: older, ref: "ref-a", key, foundation } }, true), { key, made, imageRef: "ref-a", build: { name, dependencies } });
});

test("a CI.image gets an image of its own, on top of that image and never in place of the default one", async () => {
  const base = { image: "image-aaaaaaaaaaaa", path: ".agents/ci/Dockerfile", name: "one" };
  const [plain, own, changed] = [await built(project()), await built(project(), base), await built(project(), { ...base, name: "two" })];
  assert.equal(own.key, plain.key, "a pass depends on what creates its dependencies; which CI.image it ran in is recorded beside that");
  // The image's content (image-source.ts) is in the name. A changed one is recorded where the old one was, so the old one is deleted.
  const names = await Promise.all([plain, own, changed].map(dependencies => dependencyImageName("app", dependencies)));
  assert.equal(new Set(names).size, 3);
  assert.notEqual(imageFoundation(changed.base), imageFoundation(own.base));
  assert.equal(dependencySlot("app", base), dependencySlot("app", { ...base, name: "two" }));
  assert.notEqual(dependencySlot("app", base), dependencySlot("app"));
  assert.match(JSON.stringify(await keyOf(project(), { ...base, path: "Dockerfile" })), /built from the repository's root/);
  const dockerfile = dependencyDockerfile(own, "npm ci");
  assert.match(dockerfile, /^FROM effect-ci\/image-aaaaaaaaaaaa\nUSER root\n/);
  // Its Dockerfile is built first, on the same machine, and the leftover-process check still ends the step.
  const command = writtenBuildCommand("dependencies-aaaaaaaaaaaa", dockerfile, base);
  assert.ok(command.startsWith("docker build --platform linux/amd64 --file '.agents/ci/Dockerfile' --tag effect-ci/image-aaaaaaaaaaaa '.agents/ci' || exit $?\n"));
  assert.ok(command.endsWith(buildProcessesGone));
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", command]).status, 0);
});

/** The image's own install and then a check's, both on this machine: a home and a workspace under `root`. */
const local = (root: string, script: string) => script.replaceAll("/workspace", join(root, "workspace")).replaceAll("/home/node", join(root, "home"))
  .replaceAll("/mnt/source", join(root, "source")).replaceAll("sha256sum", "cksum").replaceAll("date +%s%3N", "echo 0").replaceAll("/usr/local/bin/effect-ci-trace", traceBinary() ?? "none");
const write = (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) { mkdirSync(join(root, dirname(path)), { recursive: true }); writeFileSync(join(root, path), content); }
};

const manifest = (more: object) => JSON.stringify({ name: "r", version: "1.0.0", private: true, ...more });
const writes = (path: string, text: string) => `const f=require('fs'),p=require('path');f.mkdirSync(p.dirname('${path}'),{recursive:true});f.writeFileSync('${path}',${text})`;
/** Commits after the image's, and why a check of each installs (undefined: it doesn't). */
const later: Record<string, { readonly change: Record<string, string | null>; readonly why?: RegExp; readonly relock?: true; readonly fails?: true;
  /** This one only links it: nothing was copied. */ readonly linked?: string;
  /** Yarn never reads what changed, or its locked install refuses the change. */ readonly yarn?: "unread" | "refuses" }> = {
  "only source": { change: { "src/a.js": "2", "readme.md": "2", "src/new/b.js": "1" } },
  "what the project's own script reads": { change: { "config.txt": "two" }, why: /^config\.txt changed/ },
  "what a dependency's script reads": { change: { "schema.txt": "two" }, why: /^schema\.txt changed/ },
  "a file: dependency": { change: { "vendor/dep/i.js": "module.exports='NEW'" }, why: /^vendor\/dep/, linked: "npm", yarn: "refuses" },
  "a program a workspace package's script builds": { change: { "lib/build.js": writes("out/t.js", "'#!/usr/bin/env node\\nconsole.log(2)'") }, why: /^lib\/build\.js changed/ },
  "a new .npmrc": { change: { ".npmrc": "fund=false\n" }, why: /npmrc/, yarn: "unread" },
  "how Git writes the files": { change: { "src/.gitattributes": "* text eol=crlf\n" }, why: /gitattributes changed/ },
  "a script that now fails": { change: { "post.js": "process.exit(3)" }, why: /^post\.js changed/, fails: true },
  "a new workspace package, its lockfile forgotten": { change: { "packages/c/package.json": JSON.stringify({ name: "c", version: "1.0.0", dependencies: { lib: "1.0.0" } }) }, why: /^packages/, fails: true },
  "another dependency, with its lockfile": { change: { "vendor/next/package.json": '{"name":"dep","version":"2.0.0","main":"i.js"}', "vendor/next/i.js": "module.exports='NEXT'",
    "package.json": manifest({ scripts: { postinstall: "node post.js" }, dependencies: { gen: "file:gen-1.0.0.tgz", dep: "file:vendor/next", lib: "1.0.0" }, workspaces: ["lib", "packages/*"] }) }, relock: true, why: /changed since/ },
  "a dependency removed, with its lockfile": { change: { "package.json": manifest({ scripts: { postinstall: "node post.js" }, dependencies: { gen: "file:gen-1.0.0.tgz" }, workspaces: ["lib", "packages/*"] }) }, relock: true, why: /changed since/ },
};
const yarnPath = ".yarn/releases/yarn.cjs";
/** Yarn's installs take twice as long: only what it could do differently. */
const forYarn = ["only source", "what the project's own script reads", "what a dependency's script reads", "a file: dependency", "a new .npmrc", "another dependency, with its lockfile"];
for (const kind of ["pnpm", "npm", "yarn with node_modules", "yarn with Plug'n'Play"] as const) test(`${kind}: a check in the image gets what its own install would give it, never what an earlier commit left`, { skip: !traceBinary() && "no tracer here" }, async t => {
  const manager = kind === "pnpm" || kind === "npm" ? kind : "yarn", yarn = manager === "yarn";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-image-install-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { EFFECT_CI_TRACED: _, ...inherited } = process.env;
  const origin = join(root, "source"), cli = join(root, "cli");
  // The host's CLI in its Container (image-install-main.ts).
  write(cli, { "effect-ci": "#!/bin/sh\nexit 1\n", "image-install-main.js": `import(${JSON.stringify(new URL("../../../packages/cloudflare/src/image-install-main.ts", import.meta.url).href)})` });
  chmodSync(join(cli, "effect-ci"), 0o755);
  const environment = { ...inherited, PATH: `${cli}:${process.env.PATH}`, CI: "true", AI_AGENT: "", HOME: join(root, "home"), XDG_CACHE_HOME: join(root, "home/.cache"), XDG_STATE_HOME: join(root, "home/.local/state"), PNPM_CONFIG_MINIMUM_RELEASE_AGE: "0" };
  const git = (cwd: string, ...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  mkdirSync(environment.HOME);
  // A dependency whose install script reads the project, as Prisma's does.
  write(join(root, "gen/package"), { "package.json": JSON.stringify({ name: "gen", version: "1.0.0", scripts: { postinstall: "node make.js" } }), "make.js": "require('fs').writeFileSync('index.js','module.exports='+JSON.stringify(require('fs').readFileSync(process.env.INIT_CWD+'/schema.txt','utf8')))" });
  mkdirSync(origin);
  execFileSync("tar", ["-czf", join(origin, "gen-1.0.0.tgz"), "-C", join(root, "gen"), "package"]);
  const start: Record<string, string> = { "package.json": manifest({ scripts: { postinstall: "node post.js" }, dependencies: { gen: "file:gen-1.0.0.tgz", dep: "file:vendor/dep", lib: "1.0.0" }, workspaces: ["lib", "packages/*"] }),
    "pnpm-workspace.yaml": "packages: [lib, 'packages/*']\nlinkWorkspacePackages: true\nonlyBuiltDependencies: [gen]\nallowBuilds:\n  gen: true\n  gen@file:gen-1.0.0.tgz: true\n",
    "vendor/dep/package.json": '{"name":"dep","version":"1.0.0","main":"i.js"}', "vendor/dep/i.js": "module.exports='OLD'", "schema.txt": "one", "config.txt": "one", "src/a.js": "1", "readme.md": "1",
    // It also edits an installed package, which another commit's install must not find in the downloads.
    "post.js": `${writes("made/post.txt", "f.readFileSync('config.txt')")};const g='node_modules/gen/make.js';if(f.readFileSync('config.txt','utf8')==='one'&&f.existsSync(g))f.appendFileSync(g,'//EDITED')`,
    ".gitignore": "node_modules\nmade\nout\n.effect-ci\n",
    // As Yarn's own docs have it.
    ...(yarn ? { ".gitignore": "node_modules\nmade\nout\n.effect-ci\n.pnp.*\n.yarn/*\n!.yarn/releases\n", [yarnPath]: readFileSync(createRequire(import.meta.url).resolve("@yarnpkg/cli-dist/bin/yarn.js"), "utf8"),
      ".yarnrc.yml": `yarnPath: ${yarnPath}\nnodeLinker: ${kind.endsWith("node_modules") ? "node-modules\nnmMode: hardlinks-global" : "pnp"}\nenableScripts: true\nenableTelemetry: false\n`, "yarn.lock": "" } : {}),
    "lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", bin: { tool: "out/t.js" }, scripts: { postinstall: "node build.js" } }), "lib/build.js": writes("out/t.js", "'#!/usr/bin/env node\\nconsole.log(1)'") };
  const lock = () => execFileSync(manager, yarn ? ["install", "--mode=update-lockfile", "--no-immutable"] : manager === "pnpm" ? ["install", "--lockfile-only", "--no-frozen-lockfile"] : ["install", "--package-lock-only", "--ignore-scripts"], { cwd: origin, stdio: "pipe", env: environment });
  const commit = (files: Record<string, string | null>) => {
    for (const [path, text] of Object.entries(files)) if (text !== null) write(origin, { [path]: text });
    git(origin, "add", "-A"); git(origin, "commit", "-qm", "c", "--allow-empty");
    return git(origin, "rev-parse", "HEAD");
  };
  write(origin, start); lock(); git(origin, "init", "-q", "-b", "main");
  const landed = commit({}), command = lockedInstall[manager];
  const shell = (cwd: string, script: string, env: object = {}) => {
    const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", local(root, script), "sh", cwd], { cwd, encoding: "utf8", env: { ...environment, ...env } });
    return { status, output: stdout + stderr };
  };
  const checkout = join(root, "workspace/repository"), image = join(root, "image");
  mkdirSync(checkout, { recursive: true });
  rmSync(join(origin, "node_modules"), { recursive: true, force: true });
  // Its context has no `.git` (writtenBuildCommand).
  const build = shell(root, /DEPENDENCIES_NODE'\n([\s\S]*?)\nDEPENDENCIES_NODE/.exec(dependencyDockerfile({ key: "a", cliVersion: "1.0.0", setup: standaloneSetup("1.0.0") }, command))![1]!.replace("cp -R /mnt/source/. .", "git -C /mnt/source archive HEAD | tar -x"));
  assert.equal(build.status, 0, build.output);
  assert.match(build.output, /commits that change nothing this install read use it/);
  assert.equal(existsSync(join(checkout, "src")) || existsSync(join(checkout, ".git")), false, "no source is left");
  renameSync(join(root, "workspace"), image);
  const imageHome = join(root, "image-home");
  renameSync(environment.HOME, imageHome);
  /** What an install leaves, by content, without the package managers' own notes. */
  const tree = (at: string) => Object.fromEntries((readdirSync(at, { recursive: true }) as string[]).filter(path => !/^\.git(\/|$)|^\.effect-ci(\/|$)|\.modules\.yaml$|\.pnpm-workspace-state|\.package-lock\.json$|\.pnpm\/lock\.yaml$|^\.yarn\/install-state\.gz$/.test(path))
    .flatMap(path => { const file = join(at, path), stat = lstatSync(file); return stat.isDirectory() ? [] : [[path, stat.isSymbolicLink() ? `-> ${readlinkSync(file)}` : readFileSync(file, "utf8")]]; }));
  const check = (revision: string, inImage: boolean) => {
    for (const path of [join(root, "workspace"), environment.HOME]) rmSync(path, { recursive: true, force: true });
    if (inImage) cpSync(imageHome, environment.HOME, { recursive: true, verbatimSymlinks: true }); else mkdirSync(environment.HOME);
    if (inImage) cpSync(image, join(root, "workspace"), { recursive: true, verbatimSymlinks: true }); else mkdirSync(checkout, { recursive: true });
    for (const args of [["init", "-q"], ["fetch", "-q", origin, revision], ["checkout", "-q", "--force", "--detach", "FETCH_HEAD"]]) git(checkout, ...args);
    const used = shell(checkout, useImageInstall);
    assert.equal(used.status, inImage ? 0 : 3, used.output);
    const { status, output } = shell(checkout, projectInstall(command), { ...packageCacheEnvironment, ...(inImage ? { EFFECT_CI_DEPENDENCY_KEY: "a" } : {}) });
    // Without node_modules, only Yarn knows where a package is.
    const loads = yarn ? shell(checkout, "yarn node -p \"[require('gen'), require('dep')]\" && yarn tool") : undefined;
    return { status, output, loads, tree: tree(checkout), why: /installing here: (.*)/.exec(output)?.[1] };
  };
  for (const [name, { change, why, relock, fails: always, linked, yarn: inYarn }] of Object.entries(later).filter(([name]) => !yarn || forYarn.includes(name))) await t.test(name, () => {
    const fails = always || yarn && inYarn === "refuses";
    git(origin, "reset", "-q", "--hard", landed);
    if (relock) { write(origin, change as Record<string, string>); lock(); }
    const revision = commit(change), own = check(revision, false), given = check(revision, true);
    if (why && linked !== manager && !(yarn && inYarn === "unread")) assert.match(given.why ?? "it didn't install", why); else assert.equal(given.why, undefined, given.output);
    assert.equal(own.status === 0, !fails, own.output);
    assert.equal(given.status, own.status, given.output);
    if (!fails) assert.deepEqual(given.tree, own.tree);
    const edited = Object.entries(given.tree).some(([path, text]) => path.endsWith("node_modules/gen/make.js") && text.includes("EDITED"));
    if (name === "only source" || change["config.txt"]) assert.equal(edited, name === "only source" && kind !== "yarn with Plug'n'Play");
    if (!fails && yarn) {
      assert.match(own.loads!.output, name.startsWith("another") ? /'NEXT'/ : /'OLD'/); assert.equal(own.loads!.status, 0, own.loads!.output);
      assert.deepEqual(given.loads, own.loads);
    }
  });
});

test("an install no other commit can have is never used: one that asks for the commit, changes Git's settings or a committed file, wasn't traced, or is another package manager's than proven", { skip: !traceBinary() && "no tracer here" }, () => {
  const yarn = [/only pnpm's, npm's and Yarn 4's/, "yarn install --immutable"] as const;
  // This `yarn` says it is a version, and may leave a file.
  for (const [script, why, install = "npm ci", fake = "", pnp = {}] of [["true", ...yarn, "echo 1.22.22"], ["true", ...yarn, "echo 3.8.7; touch .pnp.cjs"], ["true", ...yarn, "echo 4.19.0", { ".pnp.cjs": "" }], ["git rev-parse HEAD > id.txt", /changed since/], ["git config core.hooksPath .husky", /changes Git's settings/], ["echo 2 > a.txt", /changes a file the project committed/]] as const) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-image-never-"))), checkout = join(root, "workspace/repository"), cli = join(root, "cli");
    try {
      write(cli, { "effect-ci": "", "image-install-main.js": `import(${JSON.stringify(new URL("../../../packages/cloudflare/src/image-install-main.ts", import.meta.url).href)})` });
      write(cli, { yarn: `#!/bin/sh\n${fake}\n` });
      for (const name of ["effect-ci", "yarn"]) chmodSync(join(cli, name), 0o755);
      write(join(root, "source"), { "package.json": manifest({ scripts: { prepare: script } }), "package-lock.json": JSON.stringify({ name: "r", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "r", version: "1.0.0" } } }), "a.txt": "1", ...pnp });
      mkdirSync(checkout, { recursive: true }); mkdirSync(join(root, "home"));
      const { EFFECT_CI_TRACED: _, ...inherited } = process.env;
      const shell = (text: string) => { const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", local(root, text), "sh", checkout], { cwd: checkout, encoding: "utf8", env: { ...inherited, PATH: `${cli}:${process.env.PATH}`, HOME: join(root, "home") } }); return { status, output: stdout + stderr }; };
      const build = shell(/DEPENDENCIES_NODE'\n([\s\S]*?)\nDEPENDENCIES_NODE/.exec(dependencyDockerfile({ key: "a", cliVersion: "1.0.0", setup: standaloneSetup("1.0.0") }, install))![1]!);
      assert.equal(build.status, 0, build.output);
      // The same files, as another commit.
      write(checkout, Object.fromEntries(["package.json", "package-lock.json", "a.txt", ...Object.keys(pnp)].map(path => [path, readFileSync(join(root, "source", path), "utf8")])));
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "another"], ["checkout", "-q", "--detach"]]) execFileSync("git", args, { cwd: checkout });
      const used = shell(useImageInstall);
      assert.equal(used.status, 0, used.output); // macOS hides what its own Git reads from the tracer: that alone is a reason there.
      assert.match(used.output, process.platform === "darwin" ? new RegExp(`${why.source}|couldn't be traced`) : why, script);
      assert.match(shell(projectInstall(install)).output, /dependencies: installing here/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("what an install made outside the checkout goes with it, one that changes what was there makes no image, and no variable changes an install", { skip: !traceBinary() && "no tracer here" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-image-outside-"))), checkout = join(root, "workspace/repository"), cli = join(root, "cli"), home = join(root, "home"), image = join(root, "image");
  const PATH = `${cli}:${process.env.PATH}`;
  // As Cloudflare starts a check's command: of its image's variables it gets PATH only, and otherwise what the host passes.
  const shell = (text: string, env: object = {}) => { const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", local(root, text), "sh", checkout], { cwd: checkout, encoding: "utf8", env: { PATH, ...packageCacheEnvironment, ...env } }); return { status, output: stdout + stderr }; };
  const build = (prepare: string) => {
    for (const folder of ["workspace", "home", "source"]) rmSync(join(root, folder), { recursive: true, force: true });
    write(join(root, "source"), { "package.json": manifest({ scripts: { prepare: "node p.js" } }), "package-lock.json": JSON.stringify({ name: "r", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "r", version: "1.0.0" } } }), "p.js": prepare, "a.txt": "1" });
    mkdirSync(checkout, { recursive: true }); write(home, { ".profile": "1" });
    // As `docker build` runs a RUN line: with every variable the image and its base declare.
    const [, script, start] = /DEPENDENCIES_NODE'\n([\s\S]*?)\nDEPENDENCIES_NODE\n(?:#.*\n)*(.*)\n/.exec(dependencyDockerfile({ key: "a", cliVersion: "1.0.0", setup: standaloneSetup("1.0.0") }, "npm ci"))!;
    write(root, { "workspace/.install.sh": local(root, script!) });
    const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", local(root, start!.replace("su node -s ", ""))], { encoding: "utf8", env: { PATH, HOME: "/root", NODE_VERSION: "24.20.0", YARN_VERSION: "1.22.22", IMAGE_ONLY: "1" } });
    return { status, output: stdout + stderr };
  };
  try {
    write(cli, { "effect-ci": "", "image-install-main.js": `import(${JSON.stringify(new URL("../../../packages/cloudflare/src/image-install-main.ts", import.meta.url).href)})` });
    chmodSync(join(cli, "effect-ci"), 0o755);
    const changes = build("require('fs').appendFileSync(process.env.HOME + '/.profile', '2')");
    assert.notEqual(changes.status, 0); assert.match(changes.output, /the project's install changes .*\.profile, outside its checkout/);
    // It asks which run it is for, and gets no answer: neither here nor in a check.
    const made = build(`const f = require('fs'), b = process.env.HOME + '/.cache/browser'; f.mkdirSync(b, { recursive: true }); f.writeFileSync(b + '/a', '1'); f.mkdirSync(process.env.HOME + '/.cache/node/pnpm', { recursive: true }); f.writeFileSync('ran.txt', String(process.env.EFFECT_CI_REVISION) + process.env.MODE + process.env.NODE_VERSION)`);
    assert.equal(made.status, 0, made.output); assert.match(made.output, /change nothing this install read use it/);
    for (const folder of ["workspace", "home"]) { rmSync(join(image, folder), { recursive: true, force: true }); cpSync(join(root, folder), join(image, folder), { recursive: true, verbatimSymlinks: true }); }
    const check = (files: Record<string, string>, env: object = {}, command = "npm ci") => {
      for (const folder of ["workspace", "home"]) { rmSync(join(root, folder), { recursive: true, force: true }); cpSync(join(image, folder), join(root, folder), { recursive: true, verbatimSymlinks: true }); }
      cpSync(join(root, "source"), checkout, { recursive: true }); write(checkout, files);
      for (const args of [["init", "-q"], ["add", "-A", "--", "package.json", "package-lock.json", "p.js", "a.txt"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "another"], ["checkout", "-q", "--detach"]]) execFileSync("git", args, { cwd: checkout });
      const used = shell(useImageInstall);
      assert.equal(used.status, 0, used.output);
      const { status, output } = shell(projectInstall(command), { EFFECT_CI_REVISION: "abc", GITHUB_REF: "refs/heads/x", CLOUDFLARE_LOCATION: "here", EFFECT_CI_DEPENDENCY_KEY: "a", ...env });
      assert.equal(status, 0, output);
      return { output, browser: existsSync(join(home, ".cache/browser")), pnpm: existsSync(join(home, ".cache/node/pnpm")), ran: readFileSync(join(checkout, "ran.txt"), "utf8") };
    };
    const same = check({ "a.txt": "2" });
    assert.match(same.output, /from the project's image, no install/); assert.deepEqual([same.browser, same.ran], [true, "undefinedundefinedundefined"]);
    // Its own install, and nothing of the image's: not even in the home folder.
    const other = check({ "p.js": "require('fs').writeFileSync('ran.txt', 'other')" });
    assert.match(other.output, /installing here: p\.js changed/); assert.deepEqual([other.browser, other.pnpm, other.ran], [false, true, "other"], "a package manager's version stays");
    // Another checkout in the same Container starts clean.
    check({}); assert.equal(shell(useImageInstall).status, 3); execFileSync("git", ["clean", "-ffdxq"], { cwd: checkout });
    assert.equal(existsSync(join(home, ".cache/browser")), false);
    assert.match(shell(projectInstall("npm ci"), { EFFECT_CI_DEPENDENCY_KEY: "a" }).output, /installing here: the install in the project's image was used by an earlier checkout here/);
    // The host marks a Container it started from its own image instead.
    assert.match(shell(projectInstall("npm ci").replaceAll(CIInternal.otherImageFile, root), { EFFECT_CI_DEPENDENCY_KEY: "a" }).output, /installing here: the project's image didn't start/);
    assert.match(check({}, { MODE: "test" }).output, /from the project's image, no install/);
    const mode = check({ "p.js": "require('fs').writeFileSync('ran.txt', process.env.MODE + process.env.TZ + process.env.DO_NOT_TRACK)" }, { MODE: "test", TZ: "Asia/Tokyo" });
    assert.match(mode.output, /installing here: p\.js changed/); assert.equal(mode.ran, "undefinedUTC1");
    assert.match(check({}, {}, "npm ci --no-audit").output, /installing here: its image has another install/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a download an install script edited isn't kept, nor any Bun or Yarn doesn't check", () => {
  const cache = mkdtempSync(join(tmpdir(), "effect-ci-store-"));
  try {
    const hash = createHash("sha512").update("good").digest("hex"), other = createHash("sha512").update("other").digest("hex");
    const at = (hash: string) => `pnpm/v11/files/${hash.slice(0, 2)}/${hash.slice(2)}`;
    write(cache, { [at(hash)]: "good", [`${at(hash)}-exec`]: "edited", [at(other)]: "edited", "bun/a": "a", "npm/a": "a", "yarn/a.zip": "a", "home/.yarn/berry/index/ab/cd.dat": "edited", "pnpm/v11/index.db": "x", "pnpm/v11/links/a/index.js": "a" });
    checkDownloads(cache, join(cache, "home"));
    assert.deepEqual([at(hash), `${at(hash)}-exec`, at(other), "bun/a", "home/.yarn/berry/index", "npm/a", "yarn/a.zip", "pnpm/v11/index.db", "pnpm/v11/links"].map(path => existsSync(join(cache, path))), [true, false, false, false, false, true, true, true, false]);
  } finally { rmSync(cache, { recursive: true, force: true }); }
});

test("too many hard links for one layer: the downloads go, then each installed file is its own", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-links-"));
  try {
    write(root, { ".effect-ci/cache/pnpm/a": "a", ".effect-ci/cache/pnpm/b": "b" });
    mkdirSync(join(root, "node_modules"));
    for (const [from, to] of [["a", "a1"], ["a", "a2"], ["b", "b1"]]) linkSync(join(root, ".effect-ci/cache/pnpm", from!), join(root, "node_modules", to!));
    limitHardLinks(root, 3);
    assert.ok(existsSync(join(root, ".effect-ci/cache/pnpm/a")));
    limitHardLinks(root, 2);
    assert.equal(existsSync(join(root, ".effect-ci/cache")), false);
    assert.equal(lstatSync(join(root, "node_modules/a1")).nlink, 2);
    limitHardLinks(root, 0);
    assert.deepEqual(["a1", "a2", "b1"].map(name => [lstatSync(join(root, "node_modules", name)).nlink, readFileSync(join(root, "node_modules", name), "utf8")]), [[1, "a"], [1, "a"], [1, "b"]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("workspace packages that link to each other are looked at once, and count no file twice", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-cycle-"));
  try {
    const names = ["a", "b", "c", "d"];
    write(root, { ".effect-ci/cache/pnpm/x": "x", ...Object.fromEntries(names.map(name => [`packages/${name}/index.js`, name])) });
    for (const name of names) {
      mkdirSync(join(root, "packages", name, "node_modules"));
      linkSync(join(root, ".effect-ci/cache/pnpm/x"), join(root, "packages", name, "node_modules/x"));
      for (const other of names) if (other !== name) symlinkSync(`../../${other}`, join(root, "packages", name, "node_modules", other));
    }
    // In a process of its own, with little memory: following the links takes all there is.
    const limit = `import(${JSON.stringify(new URL("../../../packages/cloudflare/src/image-install.ts", import.meta.url).href)}).then(({ limitHardLinks }) => limitHardLinks(${JSON.stringify(root)}, 4))`;
    const { status, signal, stderr } = spawnSync(process.execPath, ["--max-old-space-size=100", "--eval", limit], { encoding: "utf8", timeout: 60_000 });
    assert.deepEqual([status, signal], [0, null], stderr.slice(0, 500));
    assert.ok(existsSync(join(root, ".effect-ci/cache/pnpm/x")), "four hard links, not more");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a failed build ends with what its command printed last, and that is the reason a check gives", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-build-"));
  try {
    const image = `image-${randomUUID().slice(0, 12)}`, script = "node install.js\\n".repeat(2000);
    const run = (code: number, ...printed: ReadonlyArray<string>) => {
      writeFileSync(join(root, "docker"), `#!/bin/sh\ncat <<'PRINTED' >&2\n#6 [2/2] RUN <<EOF\n${printed.map(line => `#6 346.0 ${line}`).join("\n")}\n#6 ERROR: exit code: 134\n${script}\nERROR: failed to solve: process "${script}" did not complete successfully: exit code: 134\nPRINTED\nexit ${code}\n`, { mode: 0o755 });
      const command = writtenBuildCommand(image, "FROM x\n").replaceAll("/tmp/", `${root}/`).replace("/proc/[0-9]*/status", "/dev/null");
      return spawnSync("/bin/sh", ["-c", command], { cwd: root, encoding: "utf8", env: { PATH: `${root}:/usr/bin:/bin` } });
    };
    const failed = run(1, "Done in 1m 21.9s using pnpm v12.8.1", "", "FATAL ERROR: Allocation failed - JavaScript heap out of memory", " 1: 0x757658 node::OOMErrorHandler", "from https://bob:t0k3n@h.example/a.tgz", "Aborted");
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    // What a run keeps of it.
    const { stderr } = CIInternal.boundedCommandOutput(failed.stdout, failed.stderr);
    assert.ok(stderr.endsWith("the build's last lines:\n#6 346.0 Done in 1m 21.9s using pnpm v12.8.1\n#6 346.0 FATAL ERROR: Allocation failed - JavaScript heap out of memory\n#6 346.0 from https://…@h.example/a.tgz\n#6 346.0 Aborted\n"), stderr.slice(-600));
    assert.equal(buildFailure(Error(`Command failed (1): docker build\n${stderr}`)), "FATAL ERROR: Allocation failed - JavaScript heap out of memory");
    const passed = run(0, "Done");
    assert.equal(passed.status, 0);
    assert.doesNotMatch(passed.stderr, /last lines/);
  } finally { rmSync(root, { recursive: true, force: true }); }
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
  assert.equal((await plan({ revision: "landed", landed: true }, { image: { name, ref: "r", key: dependencies.key, foundation: imageFoundation() } })).build, undefined);
  // Of an older release: setup says so, and leaves it to a push.
  const older = await plan({ revision: "landed", landed: true }, { image: { name: "older", ref: "r", key: dependencies.key, foundation: imageFoundation() } });
  assert.equal(older.build, undefined);
  assert.match(older.message, /The next commit that lands builds it again/);
  assert.ok((await plan({ revision: "landed", landed: true }, { image: { name: "older", ref: "r", key: "other lockfile", foundation: imageFoundation() } })).build);
  assert.match((await setupDependencies({ repo: "app", head: async () => ({ revision: "a", landed: true }), key: async () => ({ reason: "no lockfile" }), current: async () => undefined })).message,
    /each check installs: no lockfile/);
});

test("the image's layers get the checkout only as a mount, and no credential; the project's .dockerignore can't hide manifests", async () => {
  const dependencies = await built(project());
  const dockerfile = dependencyDockerfile(dependencies, "npm ci");
  assert.doesNotMatch(dockerfile, /^(COPY|ADD|ARG|ENV) /m);
  assert.match(dockerfile, /RUN --mount=type=bind,source=\.,target=\/mnt\/source/);
  const command = writtenBuildCommand("image-0123456789ab", dockerfile);
  assert.doesNotMatch(command, /REGISTRY|TOKEN|PASSWORD/);
  assert.match(command, /Dockerfile\.dockerignore/);
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", command]).status, 0);
});

test("an image whose CLI can't start, or is another version, isn't built", () => {
  const root = mkdtempSync(join(tmpdir(), "image-cli-"));
  try {
    // The setup itself runs in Docker only: here, what the build does once it has installed the tools.
    const after = (cliVersion: string) => {
      const dockerfile = dependencyDockerfile({ key: "a", cliVersion, setup: standaloneSetup(cliVersion) }, "npm ci");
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
    // The real Node.js first: a version manager's own `node` would try to download 99.
    const run = () => spawnSync("/bin/sh", ["-c", local(root, projectInstall("node --version > installed"))],
      { cwd: repository, encoding: "utf8", env: { PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, HOME: join(root, "home") } });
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
    write(root, { "bin/effect-ci": "", "bin/project-node-main.js": `const fs = require("node:fs"), home = process.argv[4]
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
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a run that gave up on a slow read has no image, no key and starts no build", async () => {
  const image = { name: "dependencies-a", ref: "ref-a", key: "a", foundation: imageFoundation() };
  const slow = await chooseDependencies({ repo: "app", limit: 5, landed: async () => true, key: () => new Promise(() => {}), current: async () => ({ image }) });
  assert.deepEqual(slow, { reason: "the host took too long to read the commit's dependencies" });
});

test("an image no check can run in fails its setup with one line that says what it lacks", () => {
  const setup = (...tools: ReadonlyArray<string>) => {
    const bin = mkdtempSync(join(tmpdir(), "effect-ci-needs-"));
    try {
      // `id` answers for root, and for `node` only when the image has that user.
      const user = tools.includes("root") ? 0 : 1000;
      for (const tool of tools.filter(tool => tool !== "root" && tool !== "user")) writeFileSync(join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(bin, "id"), `#!/bin/sh\n[ "$1" = -u ] && { echo ${user}; exit; }\nexit ${tools.includes("user") ? 0 : 1}\n`, { mode: 0o755 });
      const { status, stderr } = spawnSync("/bin/sh", ["-c", imageNeeds.replace("/workspace", join(bin, "none"))], { encoding: "utf8", env: { PATH: bin } });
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

test("an install that failed while it was traced starts again from nothing", { skip: !traceBinary() && "no tracer here" }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-install-again-"))), checkout = join(root, "workspace/repository"), bin = join(root, "bin");
  try {
    // As pnpm 12 does: a file it finds in node_modules is kept, though its first try left only half of it.
    write(bin, { npm: "#!/bin/sh\nfor at in . packages/a; do\n  mkdir -p $at/node_modules/dep\n  [ -z \"$EFFECT_CI_TRACED\" ] || printf ha > $at/node_modules/dep/file\n  [ -e $at/node_modules/dep/file ] || printf half > $at/node_modules/dep/file\ndone\n[ -n \"$EFFECT_CI_TRACED\" ] || exit 0\nmkdir -p .yarn; touch .yarn/install-state.gz; exit 1\n" });
    chmodSync(join(bin, "npm"), 0o755);
    write(checkout, { "package.json": manifest({}), "packages/a/package.json": "{}", "node_modules/committed.txt": "kept" });
    for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first"], ["checkout", "-q", "--detach"]]) execFileSync("git", args, { cwd: checkout });
    write(checkout, { "made-before.txt": "kept" });
    const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", local(root, projectInstall("npm ci"))], { cwd: checkout, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: root } });
    assert.equal(status, 0, stdout + stderr);
    assert.match(stderr, /running it again without the tracer/);
    // With it, Yarn (nodeLinker: pnpm) takes a deleted package for built.
    assert.equal(existsSync(join(checkout, ".yarn/install-state.gz")), false);
    assert.deepEqual(["node_modules/dep/file", "packages/a/node_modules/dep/file", "node_modules/committed.txt", "made-before.txt"].map(path => readFileSync(join(checkout, path), "utf8")), ["half", "half", "kept", "kept"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
