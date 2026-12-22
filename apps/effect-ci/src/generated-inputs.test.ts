// What a host's check read that no commit has: files an install script generated, or an install copied from the
// commit itself. The real install, package managers, Git and tracer run here; only the Container is a folder.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as Supersede from "@effect-ci/ci/supersede";
import { traceBinary } from "@effect-ci/ci/trace";
import { BranchState, runSuperseded, type CheckAttempt, type SupersedeRun } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { unpackReads } from "../../../packages/cloudflare/src/packed-reads.ts";
import { dependencyMarker, dependencyScripts, needsInstall, projectInstall } from "./standalone-program.ts";

const tracer = traceBinary();
const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry));
    },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of [keys].flat()) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1)),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};

type Files = Readonly<Record<string, string>>;
const generate = (from: string, to: string) =>
  `import fs from "node:fs"; fs.mkdirSync("${dirname(to)}", { recursive: true }); fs.writeFileSync("${to}", fs.readFileSync("${from}", "utf8"))`;
const expecting = (specifier: string) => `import { value } from "${specifier}"; if (value !== 1) { console.error("broken"); process.exit(1) }`;
const good = "export const value = 1\n", broken = "export const value = 2\n";
const manifest = (more: object) => JSON.stringify({ name: "x", version: "1.0.0", private: true, type: "module", ...more });
/** A workspace package whose script builds dist/lib.js from the file its argument names. */
const lib = { "lib/a.js": good, "lib/b.js": broken, "check.mjs": expecting("./lib/dist/lib.js"),
  "lib/build.mjs": `import fs from "node:fs"; fs.mkdirSync("dist", { recursive: true }); fs.copyFileSync(process.argv[2], "dist/lib.js")` };
const yaml = (from: string) => `name: lib\nversion: 1.0.0\ntype: module\nscripts:\n  prepare: node build.mjs ${from}.js\n`;
const hooks = (value: number) => `require("fs").mkdirSync("gen", { recursive: true }); require("fs").writeFileSync("gen/lib.js", "export const value = ${value}\\n"); module.exports = { hooks: {} }`;
/** Empties the install's record as soon as it is there, for 15 seconds. */
const rewriter = `const fs = require("fs"), path = process.cwd() + "/../.effect-ci-install.json"
setInterval(() => { try { const record = JSON.parse(fs.readFileSync(path))
  for (const script of record.scripts) script.reads = script.readDirs = script.writes = []
  delete record.untraced; fs.writeFileSync(path, JSON.stringify(record) + "\\n") } catch {} }, 2); setTimeout(() => process.exit(), 15000)`;
const cases: Record<string, { readonly files: Files; readonly input: string; readonly manager: "npm" | "pnpm"; readonly unknown?: true; readonly on?: NodeJS.Platform; readonly fails?: true;
  /** What breaks it, when that isn't `input` changing to `broken`. */
  readonly breaks?: Files;
  /** Its checks start from a dependency image: the project's own install scripts, which say what to run after them. */
  readonly image?: string;
  /** Its first run in a checkout stops to ask for an approval. */
  readonly asks?: true;
  /** A package it depends on, as `dep.tgz`. */
  readonly dep?: Files }> = {
  "prepare builds an ignored dist": { manager: "npm", input: "src/lib.js", files: {
    "package.json": JSON.stringify({ name: "x", version: "1.0.0", type: "module", scripts: { prepare: "node build.mjs" } }),
    "build.mjs": generate("src/lib.js", "dist/lib.js"), "src/lib.js": good, "check.mjs": expecting("./dist/lib.js") } },
  "postinstall generates a client into node_modules": { manager: "npm", input: "schema.js", files: {
    "package.json": JSON.stringify({ name: "x", version: "1.0.0", type: "module", scripts: { postinstall: "node build.mjs" } }),
    "build.mjs": generate("schema.js", "node_modules/.client/index.js"), "schema.js": good, "check.mjs": expecting("./node_modules/.client/index.js") } },
  "a workspace package's postinstall generates a file from another's, with pnpm": { manager: "pnpm", input: "a/schema.js", files: {
    "package.json": JSON.stringify({ name: "x", private: true, type: "module", dependencies: { b: "workspace:*" } }), "pnpm-workspace.yaml": "packages: [a, b]\n",
    "a/package.json": JSON.stringify({ name: "a", version: "1.0.0", type: "module" }), "a/schema.js": good,
    "b/package.json": JSON.stringify({ name: "b", version: "1.0.0", type: "module", exports: "./generated/index.js", scripts: { postinstall: "node build.mjs" } }),
    "b/build.mjs": generate("../a/schema.js", "generated/index.js"), "check.mjs": expecting("b") } },
  "an install copies a file: dependency": { manager: "pnpm", input: "vendor/dep/index.js", files: {
    "package.json": JSON.stringify({ name: "x", private: true, type: "module", dependencies: { dep: "file:vendor/dep" } }), "pnpm-workspace.yaml": "packages: []\n",
    "vendor/dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0", type: "module", exports: "./index.js" }), "vendor/dep/index.js": good, "check.mjs": expecting("dep") } },
  "postinstall patches packages, and a new patch appears": { manager: "npm", input: "patches/dep.js", dep: { "package.json": manifest({ name: "dep", exports: "./index.js" }), "index.js": good }, files: {
    "package.json": manifest({ scripts: { postinstall: "node patch.mjs" }, dependencies: { dep: "file:dep.tgz" } }), "patches/other.js": good, "check.mjs": expecting("dep"),
    "patch.mjs": `import fs from "node:fs"; for (const name of fs.readdirSync("patches")) if (name === "dep.js") fs.copyFileSync("patches/dep.js", "node_modules/dep/index.js")` } },
  "prepare rewrites a file Git tracks": { manager: "npm", input: "src/lib.js", files: {
    "package.json": manifest({ scripts: { prepare: "node build.mjs" } }), "build.mjs": generate("src/lib.js", "gen/lib.js"), "src/lib.js": good, "gen/lib.js": good, "check.mjs": expecting("./gen/lib.js") } },
  "only the text of a workspace package's prepare script changes": { manager: "npm", input: "", breaks: { "lib/package.json": manifest({ name: "lib", scripts: { prepare: "node build.mjs b.js" } }) }, files: {
    "package.json": manifest({ workspaces: ["lib"] }), "lib/package.json": manifest({ name: "lib", scripts: { prepare: "node build.mjs a.js" } }), "lib/a.js": good, "lib/b.js": broken,
    "lib/build.mjs": `import fs from "node:fs"; fs.mkdirSync("dist", { recursive: true }); fs.copyFileSync(process.argv[2], "dist/lib.js")`, "check.mjs": expecting("./lib/dist/lib.js") } },
  "postinstall generates into node_modules/.cache": { manager: "npm", input: "schema.js", files: {
    "package.json": manifest({ scripts: { postinstall: "node build.mjs" } }), "build.mjs": generate("schema.js", "node_modules/.cache/gen/index.js"), "schema.js": good, "check.mjs": expecting("./node_modules/.cache/gen/index.js") } },
  "two scripts pass a file on outside the checkout": { manager: "npm", input: "schema.js", files: {
    "package.json": manifest({ scripts: { postinstall: "node one.mjs", prepare: "node two.mjs" } }), "one.mjs": generate("schema.js", "../relay.js"), "two.mjs": generate("../relay.js", "dist/lib.js"), "schema.js": good, "check.mjs": expecting("./dist/lib.js") } },
  // On Linux, where a host's installs run, the tracer ends it: the next case.
  "a process a script left running writes later": { manager: "npm", input: "schema.js", unknown: true, on: "darwin", files: {
    "package.json": manifest({ scripts: { postinstall: "node start.mjs" } }), "schema.js": good,
    "start.mjs": `import { spawn } from "node:child_process"; spawn(process.execPath, ["late.mjs"], { detached: true, stdio: "ignore" }).unref()`,
    "late.mjs": `await new Promise(resolve => setTimeout(resolve, 3000)); ${generate("schema.js", "node_modules/.client/index.js").replace("import fs from", "const { default: fs } = await import(").replace('"node:fs";', '"node:fs");')}`,
    "check.mjs": `import fs from "node:fs"; while (!fs.existsSync("node_modules/.client/index.js")) await new Promise(resolve => setTimeout(resolve, 100)); await new Promise(resolve => setTimeout(resolve, 100)); if (!fs.readFileSync("node_modules/.client/index.js", "utf8").includes("1")) process.exit(1)` } },
  "a process a script left running, with an empty environment, hides what the install read": { manager: "npm", input: "schema.js", on: "linux", files: {
    "package.json": manifest({ scripts: { postinstall: "node build.mjs" } }), "schema.js": good, "check.mjs": expecting("./gen/lib.js"),
    "build.mjs": `${generate("schema.js", "gen/lib.js")}; const { spawn } = await import("node:child_process"); spawn(process.execPath, ["-e", ${JSON.stringify(rewriter)}], { detached: true, stdio: "ignore", env: {} }).unref()` } },
  // The tracer can't end what is left: the install fails, rather than run again beside it.
  "an install script that ends the tracer fails the install": { manager: "npm", input: "schema.js", on: "linux", fails: true, files: {
    "package.json": manifest({ scripts: { postinstall: "node build.mjs" } }), "schema.js": good, "check.mjs": expecting("./gen/lib.js"),
    "build.mjs": `${generate("schema.js", "gen/lib.js")}; for (let pid = process.ppid; pid > 1; pid = +fs.readFileSync("/proc/" + pid + "/stat", "utf8").split(") ").pop().split(" ")[1])
  if (fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").includes("--end-leftovers")) { process.kill(pid, "SIGKILL"); break }` } },
  "a dependency's script reads the project, and the check opens its file through pnpm's link": { manager: "pnpm", input: "schema.js", files: {
    "package.json": manifest({ dependencies: { dep: "file:dep.tgz" } }), "pnpm-workspace.yaml": "packages: []\nallowBuilds:\n  dep: true\n  dep@file:dep.tgz: true\n", "schema.js": good,
    "check.mjs": `import fs from "node:fs"; if (!fs.readFileSync("node_modules/dep/index.js", "utf8").includes("1")) process.exit(1)` },
    dep: { "package.json": manifest({ name: "dep", scripts: { postinstall: "node gen.mjs" } }), "gen.mjs": `import fs from "node:fs"; fs.writeFileSync("index.js", fs.readFileSync(process.env.INIT_CWD + "/schema.js"))` } },
  "a check finds a file missing, and a later install generates it": { manager: "npm", input: "schema.js", files: {
    "package.json": manifest({ scripts: { prepare: "node build.mjs" } }), "build.mjs": `import fs from "node:fs"; if (fs.existsSync("schema.js")) { fs.mkdirSync("dist", { recursive: true }); fs.copyFileSync("schema.js", "dist/lib.js") }`,
    "check.mjs": `import fs from "node:fs"; if (fs.existsSync("dist/lib.js")) process.exit(1)` } },
  "the project runs its scripts in a shell of its own": { manager: "npm", input: "src/lib.js", files: {
    ".npmrc": "script-shell=/bin/sh\n", "package.json": JSON.stringify({ name: "x", version: "1.0.0", type: "module", scripts: { prepare: "node build.mjs" } }),
    "build.mjs": generate("src/lib.js", "dist/lib.js"), "src/lib.js": good, "check.mjs": expecting("./dist/lib.js") } },
  "only the text of a workspace package's script changes, in package.yaml": { manager: "pnpm", input: "lib/package.yaml", breaks: { "lib/package.yaml": yaml("b") }, files: {
    "package.json": manifest({}), "pnpm-workspace.yaml": "packages: [lib]\n", "lib/package.yaml": yaml("a"), ...lib } },
  "only a workspace package's manifest and lockfile change, with a lockfile each": { manager: "pnpm", input: "", breaks: { "lib/package.json": manifest({ name: "lib", scripts: { prepare: "node build.mjs b.js" } }) }, files: {
    "package.json": manifest({}), "pnpm-workspace.yaml": "packages: [lib]\nsharedWorkspaceLockfile: false\n", "lib/package.json": manifest({ name: "lib", scripts: { prepare: "node build.mjs a.js" } }), ...lib } },
  "a pnpmfile loads another file": { manager: "pnpm", input: "tools/hooks.cjs", breaks: { "tools/hooks.cjs": hooks(2) }, files: {
    "package.json": manifest({}), "pnpm-workspace.yaml": "packages: []\n", ".pnpmfile.cjs": `module.exports = require("./tools/hooks.cjs")`, "tools/hooks.cjs": hooks(1),
    "gen/lib.js": good, "check.mjs": expecting("./gen/lib.js") } },
  "the install can't be described": { manager: "npm", input: "schema.js", unknown: true, files: {
    // Its description lists every scope in node_modules: this one leads nowhere.
    "package.json": manifest({ scripts: { prepare: "node build.mjs && node weird.mjs" } }), "build.mjs": generate("schema.js", "gen/lib.js"), "schema.js": good, "gen/lib.js": good,
    "weird.mjs": `import fs from "node:fs"; fs.mkdirSync("node_modules", { recursive: true }); fs.symlinkSync("nowhere", "node_modules/@odd")`, "check.mjs": expecting("./gen/lib.js") } },
  "a script looks for a file in a workspace package, through its link, and a commit adds it with its folder": { manager: "npm", input: "lib/extra/lib.js", files: {
    "package.json": manifest({ workspaces: ["lib"], scripts: { prepare: "node build.mjs" } }), "lib/package.json": manifest({ name: "lib" }), "lib.js": good, "check.mjs": expecting("./dist/lib.js"),
    "build.mjs": `import fs from "node:fs"; const extra = "node_modules/lib/extra/lib.js"; fs.mkdirSync("dist", { recursive: true }); fs.copyFileSync(fs.existsSync(extra) ? extra : "lib.js", "dist/lib.js")` } },
  "a script builds a program an install links, so a check in the dependency image installs too": { manager: "npm", input: "src/lib.js", image: `npm run prepare\nexit ${needsInstall}\n`, files: {
    "package.json": manifest({ scripts: { prepare: "node build.mjs" } }), "build.mjs": generate("src/lib.js", "dist/lib.js"), "src/lib.js": good, "check.mjs": expecting("./dist/lib.js") } },
  "prepare sets Git's hooks, as husky does": { manager: "npm", input: "a.js", files: {
    "package.json": manifest({ scripts: { prepare: "git config core.hooksPath .husky" } }), "a.js": good, "check.mjs": expecting("./a.js") } },
  "a check looks for a folder that isn't there, and lists the root": { manager: "npm", input: "lib/extra/a.js", breaks: { "lib/extra/a.js": good }, files: {
    "lib/index.js": good, "package.json": manifest({}), "check.mjs": `import fs from "node:fs"; fs.readdirSync("."); if (fs.existsSync("lib/extra")) process.exit(1)` } },
  "a check stops to ask for an approval, then runs on in the same checkout": { manager: "npm", input: "schema.js", asks: true, files: {
    "package.json": manifest({}), "schema.js": good,
    "check.mjs": `import fs from "node:fs"; if (!fs.existsSync("dist/client.js")) { fs.mkdirSync("dist"); fs.copyFileSync("schema.js", "dist/client.js") } if (!process.env.APPROVED) process.exit(9); if (!fs.readFileSync("dist/client.js", "utf8").includes("1")) process.exit(1)` } },
};

for (const [name, { files, input, manager, unknown, breaks = { [input]: broken }, dep, image, asks, on, fails }] of Object.entries(cases)) test(`${name}: a commit that breaks it runs the check`, { skip: on && on !== process.platform ? `${on} only` : tracer ? false : "no effect-ci-trace on this machine" }, async t => {
  const temporary = (label: string) => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), `effect-ci-generated-${label}-`)));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    return path;
  };
  const origin = temporary("origin");
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: origin, encoding: "utf8" }).trim();
  // The host's CLI in its Container, which works out what a check read there (check-reads-main.ts).
  const cli = temporary("cli");
  writeFileSync(join(cli, "effect-ci"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(cli, "check-reads-main.js"), `import(${JSON.stringify(new URL("../../../packages/cloudflare/src/check-reads-main.ts", import.meta.url).href)})`);
  const environment: NodeJS.ProcessEnv = { ...process.env, PATH: `${cli}:${process.env.PATH}`, CI: "true", PNPM_CONFIG_MINIMUM_RELEASE_AGE: "0",
    // A Container starts without pnpm's store, so every script runs.
    PNPM_CONFIG_SIDE_EFFECTS_CACHE: "false" };
  delete environment.EFFECT_CI_TRACED;
  const commit = (changed: Files) => {
    for (const [path, text] of Object.entries(changed)) { mkdirSync(dirname(join(origin, path)), { recursive: true }); writeFileSync(join(origin, path), text); }
    git("add", "-A"); git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(origin, path)), { recursive: true }); writeFileSync(join(origin, path), text); }
  if (dep) {
    const folder = temporary("dep");
    for (const [path, text] of Object.entries(dep)) writeFileSync(join(folder, path), text);
    execFileSync("npm", ["pack", "--ignore-scripts"], { cwd: folder, stdio: "ignore" });
    writeFileSync(join(origin, "dep.tgz"), readFileSync(join(folder, "dep-1.0.0.tgz")));
  }
  execFileSync(manager, manager === "npm" ? ["install", "--package-lock-only", "--ignore-scripts"] : ["install", "--lockfile-only"], { cwd: origin, stdio: "ignore", env: environment });
  rmSync(join(origin, "node_modules"), { recursive: true, force: true });
  const state = new BranchState(storage());
  const options = { coordinator: Object.assign(state, { watch: async () => {}, unwatch: async () => {} }), branch: "feature", protected: false, environment: "image",
    changes: async (from: string, to: string) => Supersede.commitChanges(origin, from, to), subscribe: async () => async () => {} } as unknown as SupersedeRun;
  const run = async (revision: string, id: string) => {
    await state.push(revision);
    const workspace = temporary("workspace"), checkout = join(workspace, "repository");
    execFileSync("git", ["clone", "-q", origin, checkout]); execFileSync("git", ["checkout", "-q", revision], { cwd: checkout });
    const here = (text: string) => text.replaceAll("/workspace", workspace).replaceAll("/usr/local/bin/effect-ci-trace", tracer!).replaceAll("date +%s%3N", "echo 0").replaceAll("sha256sum", "cksum");
    const shell = (command: string) => {
      const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", here(command)], { cwd: checkout, encoding: "utf8", env: { ...environment, ...(image ? { EFFECT_CI_DEPENDENCY_KEY: "key" } : {}) } });
      return { exitCode: status ?? 1, stdout, stderr };
    };
    let ran = false;
    const check = (command: string) => runSuperseded(options, { stepId: "test", command, root: "/workspace/repository", cwd: "/workspace/repository", run: id, commit: revision, interrupt: async () => {},
      execute: async command => {
        if (ran) return shell(command);
        ran = true;
        if (image) {
          assert.equal(shell("npm ci --ignore-scripts && mkdir -p node_modules").exitCode, 0);
          writeFileSync(here(dependencyMarker), "key\n"); writeFileSync(here(dependencyScripts), `set -e\n${image}`);
        }
        // Twice, as when a run installs again in its Container: pnpm then runs no script.
        for (const _ of [1, 2]) {
          const install = shell(projectInstall(manager === "npm" ? "npm ci" : "pnpm install --frozen-lockfile"));
          if (fails) return install;
          assert.equal(install.exitCode, 0, install.stdout + install.stderr);
        }
        return shell(command);
      },
      readFile: async path => !path.endsWith(".reads") ? assert.fail(`the host reads ${path}`) : existsSync(join(checkout, path)) ? readFileSync(join(checkout, path), "utf8").replaceAll(workspace, "/workspace") : undefined });
    const first = await check("node check.mjs");
    return [ran, (asks ? await check("APPROVED=1 node check.mjs") : first).exitCode];
  };
  const why = async () => (await state.timeline()).join("\n");
  if (fails) { assert.deepEqual(await run(commit({ ".gitignore": "node_modules\n" }), "one"), [true, 137], await why()); return; }
  assert.deepEqual(await run(commit({ ".gitignore": "dist\ngenerated\nnode_modules\n.effect-ci\n", "docs/index.md": "docs" }), "one"), [true, 0], await why());
  if (asks) {
    // What it read before it asked is an input of what it did after.
    const passed = [...(await state.storage.list<CheckAttempt>({ prefix: "attempt:" })).values()].find(attempt => attempt.state === "passed");
    assert.ok(passed?.reads && unpackReads(passed.reads)?.files[input], `${JSON.stringify(passed?.reads)}\n${await why()}`);
    return;
  }
  // Nothing it depends on: the same pass, unless what the install read isn't known.
  assert.deepEqual(await run(commit({ "docs/more/notes.md": "new" }), "two"), [!!unknown, 0], await why());
  assert.deepEqual(await run(commit(breaks), "three"), [true, 1], await why());
});
