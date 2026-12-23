import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { packageBuild } from "./machine-slots.ts";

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

const template = resolve("examples/walkthrough");

/** The tutorial's project outside the monorepo, with this checkout's effect-ci installed and its first publish done. */
const published = async () => {
  const root = realpathSync(temporaryDirectory(join(tmpdir(), "effect-ci-tutorial-test-")));
  cpSync(template, root, { recursive: true, filter: path => !/(?:^|\/)(?:node_modules|dist|\.vite|\.effect-ci)(?:\/|$)/.test(path) });
  // Install into this copy's own real node_modules. pnpm deliberately refuses
  // a symlinked hoist directory; no app source or install state is inherited.
  mkdirSync(join(root, ".agents"), { recursive: true });
  // The fixture is shared with the hosted showcase, which imports the SDK
  // from the workspace. A standalone tutorial imports the published package.
  for (const [file, target] of [["workflow.ts", "ci.ts"], ["program.ts", "program.ts"]])
    writeFileSync(join(root, ".agents", target), readFileSync(join(root, "tutorial", file), "utf8")
      .replaceAll('"@effect-ci/ci', '"effect-ci').replace('"../../.effect-ci/', '"../.effect-ci/'));
  // This is a NEW independent Git repository, not the checkout which launched
  // the test. An inherited GITHUB_SHA would correctly make its local diff
  // unknown/stale and run lint. Do not import the parent's source identity,
  // event, approval, transport or remote authority into this tutorial fixture.
  // Keep unrelated parent metadata present even outside GitHub so removing
  // this isolation reproduces the hosted failure in a local run as well.
  const parentEnvironment = { ...process.env, GITHUB_SHA: "f".repeat(40),
    GITHUB_REF: "refs/pull/123/merge", EFFECT_CI_REVISION: "e".repeat(40),
    EFFECT_CI_EVENT: "pull_request" };
  const environment = {
    ...Object.fromEntries(Object.entries(parentEnvironment).filter(([name]) =>
      !name.startsWith("GITHUB_") && !name.startsWith("EFFECT_CI_"))),
    AI_AGENT: "true", EFFECT_CI_REMOTE_URL: "", EFFECT_CI_REMOTE_TOKEN: "",
  };
  const run = (command: string, args: string[], ok = true) => {
    const result = spawnSync(command, args, { cwd: root, env: environment, encoding: "utf8", timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
    if (ok) assert.equal(result.status, 0, result.stdout + result.stderr + String(result.error ?? ""));
    return result;
  };
  // Install the package this checkout releases, packed as npm would publish it,
  // as the walkthrough installs effect-ci. No link back into the monorepo's sources.
  // pack.ts builds the package itself (prepack); it runs while the fixture installs and checks.
  const packed = realpathSync(temporaryDirectory(join(tmpdir(), "effect-ci-tutorial-package-")));
  // Take the lock before the commands below: they block this process's event loop.
  const release = await packageBuild();
  const packing = new Promise<string>(done => {
    const child = spawn("node", ["pack.ts", packed], { cwd: resolve("packages/effect-ci"), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("close", status => done(status === 0 ? "" : `pack.ts failed (${status})\n${output}`));
  }).finally(release);
  run("pnpm", ["install", "--prefer-offline"]);
  run("pnpm", ["check"]);
  assert.equal(await packing, "");
  const [tarball] = readdirSync(packed).filter(name => name.endsWith(".tgz"));
  run("pnpm", ["add", "-D", join(packed, tarball!)]);
  run("git", ["init", "--initial-branch=main"]);
  run("git", ["config", "user.name", "Local tutorial test"]);
  run("git", ["config", "user.email", "tutorial@example.invalid"]);
  run("git", ["add", "."]);
  run("git", ["commit", "-m", "Start tutorial"]);
  run("git", ["remote", "add", "origin", "https://github.com/example/tutorial.git"]);
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const invoke = (ok = true) => run("pnpm", ["exec", "effect-ci", "run", "--format=json"], ok);
  const parsed = () => JSON.parse(invoke().stdout);
  const pointer = join(root, ".effect-ci/deployed-site/current.json");
  const hasPublish = (result: any) => [...result.reused ?? [], ...result.steps.map((step: any) => step.id)].includes("publish local site");
  assert.ok(hasPublish(parsed()));
  const assets = readdirSync(join(root, "dist"), { recursive: true })
    .filter(path => statSync(join(root, "dist", String(path))).isFile()).sort();
  assert.deepEqual(assets, ["app.js", "index.html", "message.js"],
    "the hosted publisher must serve every emitted artifact, including shared JavaScript dependencies");
  return { root, run, invoke, parsed, pointer, hasPublish, first: readFileSync(pointer, "utf8") };
};

// Two scenarios, each from its own first publish, so test shards can share them (scripts/test.ts).
// It builds the package beside the tutorial's own install and checks: a check's usual Container ran out of memory.
const skip = totalmem() <= 4 * 2 ** 30 && "needs more than 4 GiB of memory";
test("outside the monorepo: an unchanged site publishes once, README skips CI, failed build keeps baseline", { timeout: 240_000, skip }, async () => {
  const { root, run, invoke, parsed, pointer, hasPublish, first } = await published();
  assert.ok(!hasPublish(parsed()));
  assert.equal(readFileSync(pointer, "utf8"), first);
  run("git", ["switch", "-c", "demo/readme"]);
  appendFileSync(join(root, "README.md"), "\nA README-only change.\n");
  run("git", ["add", "README.md"]);
  run("git", ["commit", "-m", "README only"]);
  const readme = parsed();
  assert.ok(!hasPublish(readme));
  assert.deepEqual([readme.steps, readme.reused], [[], undefined], "Markdown-only changes skip checkout, checks, build, and publication");
  assert.equal(readFileSync(pointer, "utf8"), first);
  writeFileSync(join(root, "packages/greeting/message.ts"), "export const greeting = ;\n");
  assert.notEqual(invoke(false).status, 0);
  assert.equal(readFileSync(pointer, "utf8"), first);
});

test("outside the monorepo: shared TS changes publish once, failed build keeps the new baseline", { timeout: 240_000, skip }, async () => {
  const { root, run, invoke, parsed, pointer, hasPublish, first } = await published();
  run("git", ["switch", "-c", "demo/shared"]);
  const appSource = readFileSync(join(root, "src/app.ts"), "utf8");
  writeFileSync(join(root, "packages/greeting/message.ts"), 'export const greeting = "Shared code ships too.";\n');
  run("git", ["add", "packages/greeting/message.ts"]);
  run("git", ["commit", "-m", "Shared module change"]);
  const shared = parsed();
  assert.ok(hasPublish(shared));
  assert.equal(shared.steps.find((step: any) => step.id === "lint")?.status, "ran");
  assert.equal(readFileSync(join(root, "src/app.ts"), "utf8"), appSource);
  const second = readFileSync(pointer, "utf8");
  assert.notEqual(second, first);
  // Follow the bundler's actual module graph; the message can live in a
  // content-hashed shared chunk rather than directly in the entry file.
  assert.equal(run(process.execPath, ["--input-type=module", "-e",
    'import("./dist/message.js").then(m => console.log(m.message))']).stdout.trim(), "Shared code ships too.");
  assert.ok(!hasPublish(parsed()));
  writeFileSync(join(root, "packages/greeting/message.ts"), "export const greeting = ;\n");
  assert.notEqual(invoke(false).status, 0);
  assert.equal(readFileSync(pointer, "utf8"), second);
  // Keep this bounded test directory for debugging a failing run; never remove
  // a user-supplied directory or any shared runtime/remote resource.
});
