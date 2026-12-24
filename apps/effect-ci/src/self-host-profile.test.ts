import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { noDependencyImages } from "./dependency-image.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { hostProfile, instanceTypes } from "../host-profile.ts";
import { buildContext, setupProject, workflowImages } from "../workflow-images.ts";
import { requiredImage } from "./host-images.ts";
import { checkEndLines, eventLines } from "./git-endpoint.ts";
import { checkRunMarker, imageAsked, localIsolatePeers, overcommitPath, startOvercommit, plannedChecks, planSecrets, unreadablePlan, skippedSteps, splitPlan, selfHostContainerOptions, standaloneContainerOptions, projectCliVersion, standaloneProgram, installedBy, type StandaloneOptions, setupDone, standaloneSetup } from "./standalone-program.ts";
import type { CheckEnd } from "./run-events.ts";
import { cacheIdentity } from "../../../packages/cloudflare/src/cache-identity.ts";
import { planProgram } from "./plan-runtime.ts";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, symlinkSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";

/** What the host's commands call /workspace, here: no folder, as on any other machine. These tests may themselves run in a
 * check's Container, and an install in its real /workspace deletes what that check's own install made, in /tmp too. */
const noWorkspace = "/no-workspace";

test("standalone uid/non-login policy cannot restore the old root runner's transport snapshot", async () => {
  assert.equal(standaloneContainerOptions.loginShell, false);
  assert.match(standaloneContainerOptions.readyCommand, /process\.getuid\(\)!==1000/);
  const request = {
    repository: "https://github.com/acme/private.git",
    key: "acme/private",
    paths: ["node_modules/.vite/task-cache", "node_modules/.modules.yaml"],
    files: [],
  };
  const legacy = await cacheIdentity({
    ...request,
    container: { image: "workspace", instance: "standard-1" },
  });
  const current = await cacheIdentity({ ...request, container: standaloneContainerOptions });
  assert.notEqual(current, legacy);
});

test("standalone is the default deployment, with its own configurable identity; demo is explicit", () => {
  assert.deepEqual(hostProfile({ EFFECT_CI_PROFILE: "demo" }), { profile: "demo" });
  assert.deepEqual(hostProfile({}), {
    profile: "standalone", name: "effect-ci", root: ".", artifactsNamespace: "effect-ci",
    maxRuns: 20, runContainers: 20, maxContainers: 20,
  });
  assert.deepEqual(
    hostProfile({
      EFFECT_CI_PROFILE: "standalone",
      EFFECT_CI_WORKER_NAME: "acme-ci",
      EFFECT_CI_PROJECT_ROOT: "apps/web",
      EFFECT_CI_INSTANCE_TYPE: "standard-3",
      EFFECT_CI_MAX_RUNS: "5",
      EFFECT_CI_RUN_CONTAINERS: "8",
      EFFECT_CI_DOCKERFILE: "./ci.Dockerfile",
    }),
    { profile: "standalone", name: "acme-ci", root: "apps/web", artifactsNamespace: "acme-ci",
      dockerfile: "./ci.Dockerfile", instance: "standard-3", maxRuns: 5, runContainers: 8, maxContainers: 20 },
  );
  for (const input of [
    { EFFECT_CI_PROFILE: "typo" },
    { EFFECT_CI_INSTANCE_TYPE: "huge" },
    { EFFECT_CI_MAX_RUNS: "0" },
    { EFFECT_CI_RUN_CONTAINERS: "101" },
    { EFFECT_CI_MAX_CONTAINERS: "0" },
    { EFFECT_CI_DOCKERFILE: "./Dockerfile.workspace", EFFECT_CI_WORKSPACE_IMAGE: "registry.cloudflare.com/a/b@sha256:" + "0".repeat(64) },
    { EFFECT_CI_PROFILE: "standalone", EFFECT_CI_PROJECT_ROOT: "../other" },
    { EFFECT_CI_PROFILE: "standalone", EFFECT_CI_PROJECT_ROOT: "/workspace" },
    { EFFECT_CI_PROFILE: "standalone", EFFECT_CI_WORKER_NAME: "bad/name" },
  ])
    assert.throws(() => hostProfile(input));
});

test("the standalone Alchemy stack owns its workflows without cross-Worker demo dependencies", () => {
  const config = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("./self-host-stack.fixture.ts", import.meta.url))], {
    encoding: "utf8", env: { ...process.env, EFFECT_CI_WORKER_NAME: "acme-ci", EFFECT_CI_PROJECT_ROOT: "apps/web" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim().split("\n").at(-1)!);
  assert.equal(config.name, "acme-ci");
  assert.ok(config.main.endsWith("src/standalone-worker.ts"));
  assert.equal(config.root, "apps/web");
  // Unset, so the Worker gives each Container its default 4 vCPU / 4 GiB / 10 GB.
  assert.equal(config.instance, undefined);
  assert.equal(config.image, "cloudflare/debian-trixie");
  assert.equal(config.dockerfile, undefined);
  assert.deepEqual(config.concurrency, { limit: 20 });
  assert.equal(config.event, "cf.artifacts.repo.pushed");
  assert.equal(config.namespace, "acme-ci");
  assert.deepEqual(config.services, []);
  assert.deepEqual(config.workflows, [
    { type: "workflow", name: "EffectCIWorkflow", workflowName: "acme-ci", className: "EffectCIWorkflow" },
    { type: "workflow", name: "ArtifactsPushWorkflow", workflowName: "acme-ci-push", className: "ArtifactsPushWorkflow" },
  ]);
});

// CI empty: under it the stack leaves EFFECT_CI_GITHUB_REPOSITORY to the deploy that set the environment up.
const compileStack = (env: Record<string, string>) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("./self-host-stack.fixture.ts", import.meta.url))], {
  encoding: "utf8", env: { ...process.env, CI: "", EFFECT_CI_DEPLOY_FROM_MAIN: "", EFFECT_CI_GITHUB_REPOSITORY: "", EFFECT_CI_WORKER_NAME: "acme-ci", ...env },
  stdio: ["ignore", "pipe", "pipe"],
}).trim().split("\n").at(-1)!) as { tokens: ReadonlyArray<string>; tokenEnv: ReadonlyArray<string>; image: string; dependencyImages?: string };

test("a host builds dependency images unless its owner turned them off, or it has an image of its own", () => {
  const why = (env: Record<string, string>) => {
    const { image, dependencyImages, tokenEnv } = compileStack(env);
    return noDependencyImages({ EFFECT_CI_DEPENDENCY_IMAGES: dependencyImages, EFFECT_CI_WORKSPACE_IMAGE: image }, tokenEnv.length > 0);
  };
  assert.equal(why({}), undefined);
  assert.equal(why({ EFFECT_CI_DEPENDENCY_IMAGES: "0" }), "dependency images are off on this host");
  assert.equal(why({ EFFECT_CI_WORKSPACE_IMAGE: `registry.cloudflare.com/a/b@sha256:${"0".repeat(64)}` }), "this host has its own workspace image");
});

test("a plain setup creates no user API tokens: one account token reaches only the Containers API", () => {
  const config = compileStack({});
  assert.deepEqual(config.tokens, ["AccountApiToken ContainersToken"]);
  assert.deepEqual(config.tokenEnv, ["CLOUDFLARE_CONTAINERS_TOKEN"]);
});

test("deploy-from-main (and host CD) adds the issuer and deploy tokens, and the Worker holds only the issuer", () => {
  for (const env of [{ EFFECT_CI_DEPLOY_FROM_MAIN: "1" }, { EFFECT_CI_GITHUB_REPOSITORY: "acme/ci" }]) {
    const config = compileStack(env);
    assert.deepEqual(config.tokens, ["UserApiToken DeployToken", "UserApiToken TokenIssuer"]);
    assert.deepEqual(config.tokenEnv, ["CLOUDFLARE_TOKEN_ISSUER"]);
  }
});

test("the self-host provisions the managed image as root, then runs project commands as node", () => {
  const options = selfHostContainerOptions(undefined, "0.1.2");
  assert.match(options.setupCommand, /effect-ci@0\.1\.2/);
  assert.equal(options.image, "cloudflare/debian-trixie");
  assert.equal(options.user, "node");
  assert.match(options.readyCommand, /process\.getuid\(\)!==1000/);
  for (const tool of ["git", "curl", "python3", "jq", "libatomic1", "openssh-client", "procps", "unzip", "xz-utils", "zip", "zstd"]) assert.match(options.setupCommand, new RegExp(`apt-get install.* ${tool} `));
  for (const tool of ["pnpm", "vp", "mise"]) assert.match(options.setupCommand, new RegExp(`command -v ${tool}|bin/${tool}`));
  assert.match(selfHostContainerOptions().setupCommand, /command -v effect-ci/);
  // No sudo: containers run with no_new_privs, so it could never work.
  assert.doesNotMatch(options.setupCommand, /sudo/);
  // A BYO Dockerfile is the named image "workspace", provisioned the same way.
  assert.equal(selfHostContainerOptions("workspace").image, "workspace");
});

test("a baked image's effect-ci CLI is kept only at the host's version", () => {
  const command = selfHostContainerOptions(undefined, "0.1.2").setupCommand;
  // Up to where the next item starts, which a Linux machine prints.
  const line = command.slice(command.indexOf('[ "$(effect-ci --version')).split("\ndate '+effect-ci-setup")[0]!;
  const root = mkdtempSync(join(tmpdir(), "effect-ci-cli-"));
  try {
    const bin = join(root, "bin"), installed = join(root, "lib/effect-ci"), next = join(root, "next/package");
    const put = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
    // `npm pack` gives the release; anything else is a whole install.
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), `#!/bin/sh\ncase "$1" in root) echo ${root}/lib;; pack) tar -czf "$5/effect-ci-0.1.2.tgz" -C ${root}/next package;; *) echo installed $*;; esac\n`, { mode: 0o755 });
    symlinkSync(join(installed, "cli.sh"), join(bin, "effect-ci"));
    symlinkSync(process.execPath, join(bin, "node"));
    const cli = (to: string, version: string, dependencies: object) => {
      rmSync(to, { recursive: true, force: true });
      put(join(to, "package.json"), JSON.stringify({ version, dependencies, bin: { "effect-ci": "./cli.sh" } }));
      put(join(to, "cli.sh"), `#!/bin/sh\necho ${version}\n`);
      chmodSync(join(to, "cli.sh"), 0o755);
      put(join(to, "dist/node_modules/own/index.js"), version);
      put(join(to, `only-${version}`), "");
    };
    const run = () => execFileSync("/bin/sh", ["-c", line], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
    cli(next, "0.1.2", { effect: "4" });
    cli(installed, "0.1.2", { effect: "4" });
    assert.equal(run(), "");
    // The same dependencies: only the CLI's own files change.
    cli(installed, "0.1.1", { effect: "4" });
    put(join(installed, "node_modules/effect/index.js"), "kept");
    assert.equal(run(), "");
    assert.equal(execFileSync(join(bin, "effect-ci"), { encoding: "utf8" }), "0.1.2\n");
    assert.deepEqual(readdirSync(installed).sort(), ["cli.sh", "dist", "node_modules", "only-0.1.2", "package.json"]);
    assert.equal(readFileSync(join(installed, "dist/node_modules/own/index.js"), "utf8"), "0.1.2");
    assert.equal(readFileSync(join(installed, "node_modules/effect/index.js"), "utf8"), "kept");
    // Other dependencies, or no CLI yet: a whole install.
    cli(installed, "0.1.1", { effect: "3" });
    assert.match(run(), /installed .*effect-ci@0\.1\.2/);
    assert.deepEqual(readdirSync(join(root, "lib")), ["effect-ci"], "nothing left beside it");
    rmSync(installed, { recursive: true });
    assert.match(run(), /installed .*effect-ci@0\.1\.2/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a Container of an image that is set up sets up nothing, and after a release only the CLI", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-setup-"));
  try {
    const here = (script: string) => script.replaceAll(setupDone, join(root, "share/setup"));
    // What an image's build ends with.
    const built = (version: string) => execFileSync("/bin/sh", ["-euc", here(standaloneSetup(version).split("\n").at(-1)!)]);
    // Each item that would run, by its name.
    const start = here(selfHostContainerOptions(undefined, "0.1.2").setupCommand).split("\n").flatMap(line =>
      /^(s=|\[ "\$s"|if \[ "\$\{s%|exit 0; fi$)/.test(line) ? [line] : /^date '\+effect-ci-setup %s%3N (.+?)'/.exec(line)?.[1]!.replace(/.*/, "echo '$&'") ?? []).join("\n");
    const run = () => execFileSync("/bin/sh", ["-c", start], { encoding: "utf8" }).trim().split("\n");
    assert.ok(run().length > 9, "no image of ours");
    built("0.1.1");
    assert.deepEqual(run(), ["npm install --global effect-ci@0.1.2", "done"]);
    built("0.1.2");
    assert.deepEqual(run(), [""]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a Container that starts before npm serves the host's version waits for the download, past the CDN's cached 404", () => {
  const command = selfHostContainerOptions(undefined, "0.1.2").setupCommand;
  // Up to where the next item starts, which a Linux machine prints.
  const line = command.slice(command.indexOf('[ "$(effect-ci --version')).split("\ndate '+effect-ci-setup")[0]!;
  const bin = mkdtempSync(join(tmpdir(), "effect-ci-cli-"));
  const stub = (name: string, script: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const integrity = `sha512-${createHash("sha512").update("the release").digest("base64")}`;
  try {
    stub("effect-ci", "exit 127");
    stub("sleep", "exit 0");
    symlinkSync(process.execPath, join(bin, "node"));
    // The version is listed; npm's own install of it fails `refused` times.
    const run = ({ status, failures = 0, file = "the release", refused = 9 }: { status: number; failures?: number; file?: string; refused?: number }) => {
      for (const log of ["asked", "tried"]) writeFileSync(join(bin, log), "");
      stub("npm", `case "$*" in view*) echo "${integrity}";; install*.tgz) echo "installed the download";; ` +
        `install*effect-ci@0.1.2) echo x >> ${bin}/tried; [ "$(wc -l < ${bin}/tried)" -gt ${refused} ] && echo "installed by npm";; *) exit 1;; esac`);
      stub("curl", `case "$*" in *http_code*) printf ${status}; exit 0;; esac\necho "$*" >> ${bin}/asked; [ "$(wc -l < ${bin}/asked)" -gt ${failures} ] || exit 22\n` +
        `while [ "$1" != -o ]; do shift; done; printf '${file}' > "$2"`);
      return spawnSync("/bin/sh", ["-euc", `${line}\necho "and goes on"`], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
    };
    assert.equal(run({ status: 404, failures: 3 }).stdout, "installed the download\nand goes on\n");
    const asked = readFileSync(join(bin, "asked"), "utf8").trim().split("\n");
    assert.equal(asked.length, 4);
    for (const line of asked) assert.match(line, /\.tgz\?t=\d+$/);
    const never = run({ status: 404, failures: 1000 });
    assert.equal(never.status, 1);
    assert.match(never.stderr, /effect-ci 0\.1\.2 can't be downloaded from npm/);
    // A file other than the one npm lists is never installed, whether npm or this download finds it.
    const other = run({ status: 404, file: "something else" });
    assert.deepEqual([other.status, other.stdout], [1, ""]);
    assert.match(other.stderr, /isn't the file npm lists/);
    const refused = run({ status: 200 });
    assert.deepEqual([refused.status, refused.stdout, readFileSync(join(bin, "asked"), "utf8")], [1, "", ""], "npm refused it: no other way in");
    assert.equal(run({ status: 200, refused: 1 }).stdout, "installed by npm\nand goes on\n", "a failure that passes");
  } finally { rmSync(bin, { recursive: true, force: true }); }
});

test("every start lets a step map more address space than the Container's memory, like ubuntu-latest (#847)", () => {
  const start = selfHostContainerOptions(undefined, "0.1.2").startCommand;
  assert.ok(start.startsWith(`${startOvercommit}\n`), "first: before dockerd's early exit");
  const dir = mkdtempSync(join(tmpdir(), "effect-ci-overcommit-"));
  try {
    const knob = join(dir, "overcommit_memory");
    const run = () => execFileSync("/bin/sh", ["-c", startOvercommit.replaceAll(overcommitPath, knob)]);
    writeFileSync(knob, "0\n");
    run();
    assert.equal(readFileSync(knob, "utf8").trim(), "1");
    // A kernel that refuses the write (a read-only /proc) still starts.
    rmSync(dir, { recursive: true, force: true });
    run();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only images with Docker Engine start a daemon; node may use it", () => {
  const options = selfHostContainerOptions(undefined, "0.1.2");
  assert.doesNotMatch(options.setupCommand, /docker/);
  assert.match(options.startCommand, /(^|\n)\[ -x \/usr\/sbin\/dockerd \] \|\| exit 0;.*dockerd --group node/);
  assert.match(options.readyCommand, /docker info/);
  // An image without dockerd is ready at once, on every start (snapshot restores re-check readiness).
  const docker = options.readyCommand.slice(options.readyCommand.indexOf("&& ") + 3);
  assert.ok(!existsSync("/usr/sbin/dockerd"));
  assert.equal(execFileSync("/bin/sh", ["-c", `${docker}; echo ready`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), "ready\n");
});

test("the host deploy builds the CI.image Dockerfiles its project's own workflow names, by content", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-images-")), project = join(root, "a");
  const named = (path: string) => `yield* CI.image(new URL(${JSON.stringify(path)}, import.meta.url))\n`;
  const write = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  try {
    const dockerfile = "FROM node:24\nRUN apt-get install docker.io\n";
    // ci.ts, and what it imports: paths resolve from the file that names them.
    write("a/.agents/ci.ts", `import "./ci/build.ts"\nimport * as CI from "effect-ci"\nconst later = await import("../tools/image.ts")\n${named("./ci/Dockerfile")}`);
    write("a/.agents/ci/build.ts", `import { x } from "../ci.ts"\n${named("./Dockerfile")}`);
    write("a/.agents/ci/Dockerfile", dockerfile);
    write("a/tools/image.ts", named("./Dockerfile")); write("a/tools/Dockerfile", "FROM node:26\n");
    // Another workflow in the repository, an example's or a skill's, is no part of it.
    write("a/examples/x/.agents/ci.ts", named("./Dockerfile")); write("a/examples/x/.agents/Dockerfile", "FROM bun\n");
    write("a/.agents/skills/ci/example.ts", named("./missing"));
    const found = workflowImages(project);
    assert.deepEqual(found.map(image => image.dockerfile).sort(), [join(project, ".agents/ci/Dockerfile"), join(project, "tools/Dockerfile")]);
    // Named as the run names it.
    const images = found.filter(image => image.name === CIInternal.imageName(dockerfile));
    assert.equal(images.length, 1);
    assert.match(images[0]!.name, /^image-[0-9a-f]{12}$/);
    write("a/.agents/ci/build.ts", named("./Dockerfil"));
    assert.throws(() => workflowImages(project), /^Error: \.agents\/ci\/build\.ts: CI\.image\(new URL\("\.\/Dockerfil", import\.meta\.url\)\) must name a Dockerfile/);
    write("b/Dockerfile", dockerfile);
    write("a/.agents/ci/build.ts", named("../../../b/Dockerfile"));
    assert.throws(() => workflowImages(project), /inside the project/);
    assert.deepEqual(workflowImages(root), [], "no workflow, no image");

    // In the run: a typo fails everywhere; otherwise a no-op locally, passes in its
    // own image, and elsewhere asks for it by its path, for the run to build.
    const url = new URL("a/.agents/ci/Dockerfile", `file://${root}/`);
    const previous = { cwd: process.cwd(), image: process.env.EFFECT_CI_IMAGE };
    process.chdir(join(root, "a"));
    try {
      delete process.env.EFFECT_CI_IMAGE;
      await assert.rejects(Effect.runPromise(CI.image(new URL("./Dockerfil", url))), /CI\.image: no Dockerfile at .*\/a\/\.agents\/ci\/Dockerfil\./);
      await Effect.runPromise(CI.image(url));
      process.env.EFFECT_CI_IMAGE = images[0]!.name;
      await Effect.runPromise(CI.image(url));
      process.env.EFFECT_CI_IMAGE = "default";
      const required = await Effect.runPromise(Effect.flip(CI.image(url)));
      assert.match(required.message, new RegExp(`CI_IMAGE_REQUIRED: this workflow runs in the host's "${images[0]!.name}" image \\(\\.agents/ci/Dockerfile\\)`));
      // The host builds it from the checkout: the path is the project's, never the Dockerfile text.
      assert.deepEqual(requiredImage(required.message, "a"), { image: images[0]!.name, path: "a/.agents/ci/Dockerfile" });
      assert.doesNotMatch(required.message, /FROM node/);
    } finally {
      process.chdir(previous.cwd);
      if (previous.image === undefined) delete process.env.EFFECT_CI_IMAGE; else process.env.EFFECT_CI_IMAGE = previous.image;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an image is named after its Dockerfile and the context files it copies, like a lockfile", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-image-inputs-"));
  try {
    // The Dockerfile sits at the project root, so the lockfile is in its build context.
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, "Dockerfile.ci"), "FROM node:24\nCOPY --from=docker.io/cloudflare/sandbox:1.0.0 /usr/local/bin/sandbox-shim /usr/local/bin/\n" +
      "COPY pnpm-lock.yaml pnpm-workspace.yaml ./\nRUN pnpm fetch\n");
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(root, "README.md"), "not copied\n");
    writeFileSync(join(root, ".agents/ci.ts"), 'yield* CI.image(new URL("../Dockerfile.ci", import.meta.url))');
    const named = () => workflowImages(root)[0]!.name;
    const first = named();
    // What the run computes is what the host deploy built: CI.image passes in it.
    const previous = { cwd: process.cwd(), image: process.env.EFFECT_CI_IMAGE };
    process.chdir(root);
    try {
      process.env.EFFECT_CI_IMAGE = first;
      await Effect.runPromise(CI.image(new URL("Dockerfile.ci", `file://${root}/`)));
    } finally {
      process.chdir(previous.cwd);
      if (previous.image === undefined) delete process.env.EFFECT_CI_IMAGE; else process.env.EFFECT_CI_IMAGE = previous.image;
    }
    writeFileSync(join(root, "README.md"), "edited, still not copied\n");
    assert.equal(named(), first);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters: {}\n");
    const second = named();
    assert.notEqual(second, first);
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    assert.equal(named(), first);
    // A Dockerfile that copies nothing from its context keeps its Dockerfile-only name.
    assert.equal(CIInternal.imageName("FROM node:24\n", root), CIInternal.imageName("FROM node:24\n"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("this repository's host gets its own workflow's image, and none of its examples'", () => {
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  assert.deepEqual(workflowImages(repository).map(image => relative(repository, image.dockerfile)), [".agents/ci/deploy-host.Dockerfile"]);
});

test("two checkouts of one repository give the same image resources: setup from either plans no image change", () => {
  // The deploy's state compares each image's props; an absolute path made a setup from another
  // checkout (a worktree, a fresh clone) rebuild every image.
  const examples = fileURLToPath(new URL("../../../examples/system-package", import.meta.url));
  const checkouts = [mkdtempSync(join(tmpdir(), "checkout-a-")), mkdtempSync(join(tmpdir(), "checkout-b-"))];
  try {
    const resources = checkouts.map(checkout => {
      cpSync(examples, join(checkout, "examples/system-package"), { recursive: true });
      mkdirSync(join(checkout, ".git"));
      const project = setupProject(checkout, "examples/system-package");
      return workflowImages(project).map(image => ({ name: image.name, ...buildContext(image, checkout) }));
    });
    assert.deepEqual(resources[0], [{ name: resources[0]![0]!.name, context: "examples/system-package/.agents", dockerfile: "Dockerfile" }]);
    assert.deepEqual(resources[1], resources[0]);
  } finally { for (const checkout of checkouts) rmSync(checkout, { recursive: true, force: true }); }
});

test("setup outside a repository's root refuses, instead of finding no images and deleting them", () => {
  const checkout = mkdtempSync(join(tmpdir(), "checkout-"));
  try {
    mkdirSync(join(checkout, ".git"));
    mkdirSync(join(checkout, "packages/effect-ci"), { recursive: true });
    assert.equal(setupProject(checkout, "."), join(checkout, "."));
    assert.throws(() => setupProject(join(checkout, "packages/effect-ci"), "."), /Run effect-ci setup from your repository's root: .*packages\/effect-ci is not one/);
  } finally { rmSync(checkout, { recursive: true, force: true }); }
});

test("the Worker accepts exactly the instance types the deploy profile accepts", () => {
  const worker = readFileSync(new URL("./standalone-worker.ts", import.meta.url), "utf8");
  assert.match(worker, new RegExp(`instanceTypes = ${JSON.stringify(instanceTypes).replaceAll(",", ", ").replace(/[[\]]/g, "\\$&")} as const`));
});

test("standalone selects authored goals in root and nested workspaces without running the default", async () => {
  const repository = mkdtempSync(join(tmpdir(), "effect-ci-hosted-workflow-"));
  try {
  for (const root of [".", "apps/web"]) {
    const project = join(repository, root);
    mkdirSync(join(project, ".agents"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module", packageManager: "pnpm@12.8.1" }));
    // Exercise the real frozen CI install, not an ambient local-mode install.
    // Reuse node-pnpm's locked package-manager identity, without its own dependencies.
    writeFileSync(join(project, "pnpm-lock.yaml"),
      readFileSync(new URL("../../../examples/node-pnpm/pnpm-lock.yaml", import.meta.url), "utf8")
        .replace(/\nimporters:\n(?![\s\S]*\nimporters:\n)[\s\S]*$/, "\nimporters:\n\n  .: {}\n"));
    writeFileSync(join(project, ".agents/ci.ts"), `
      import * as CI from "@effect-ci/ci";
      const setup = CI.step("shared setup", function* () {
        const source = yield* CI.Source;
        yield* (yield* source.checkout()).exec("printf setup >> setup.txt");
      });
      export const notes = CI.step("conference notes", function* () {
        yield* setup;
        const source = yield* CI.Source;
        return yield* (yield* source.checkout()).exec("printf authored > notes.txt");
      });
      export const build = CI.step("build", function* () {
        yield* setup;
        const source = yield* CI.Source;
        return yield* (yield* source.checkout()).exec("printf built > build.txt");
      });
      const all = CI.step("default suite", function* () {
        const source = yield* CI.Source;
        return yield* (yield* source.checkout()).exec("printf default > default.txt");
      });
      export default CI.workflow("my conference workflow", () => all);
    `);
    const commands: Array<{ cwd: string; command: string }> = [];
    const output: string[] = [];
    const run = (targets: ReadonlyArray<string> = []) => CI.runPromise(standaloneProgram(root, targets).workflow, {
      output: "silent",
      ci: true,
      source: { checkout: Effect.sync(() => CI.Workspace.local(repository)) },
      workspaceFileSystem: {
        readFile: (workspace, path) =>
          Effect.sync(() => { try { return readFileSync(join(workspace.cwd, path), "utf8"); } catch { return undefined; } }),
        exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
      },
      executor: {
        execute: (command) => Effect.sync(() => {
          commands.push({ cwd: command.workspace.cwd, command: command.command });
          // Only the transport's image-local runtime path changes for this local
          // process proof. The real CLI discovers and imports the project itself.
          const local = command.command.replaceAll("/workspace", noWorkspace).replaceAll("/opt/effect-ci/src/hosted.ts",
            fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url)));
          try {
            const stdout = execFileSync("/bin/sh", ["-c", local], { cwd: command.workspace.cwd,
              env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 20_000 });
            output.push(stdout);
            return { exitCode: 0, stdout, stderr: "" };
          } catch (error) {
            const failure = error as { status: number; stdout: string; stderr: string };
            return { exitCode: failure.status ?? 1, stdout: failure.stdout, stderr: failure.stderr };
          }
        }),
      },
    });
    await run(["notes", "build"]);
    assert.ok(output.some(text => text.includes("CI execution summary: my conference workflow/notes+build")));
    assert.equal(readFileSync(join(project, "notes.txt"), "utf8"), "authored");
    assert.equal(readFileSync(join(project, "build.txt"), "utf8"), "built");
    assert.equal(readFileSync(join(project, "setup.txt"), "utf8"), "setup");
    assert.equal(existsSync(join(project, "default.txt")), false);
    assert.ok(commands.every((command) => command.cwd === project));
    assert.equal(commands.filter((command) => command.command.startsWith("# effect-ci install")).length, 1);
    assert.ok(commands.find((command) => command.command.startsWith("# effect-ci install"))?.command.includes("--frozen-lockfile"));
    await assert.rejects(run(["notes", "missing"]));
    assert.equal(readFileSync(join(project, "setup.txt"), "utf8"), "setup",
      "all requested goals are checked before any authored action executes");
    assert.equal(existsSync(join(project, "default.txt")), false);
    await run();
    assert.equal(readFileSync(join(project, "default.txt"), "utf8"), "default");
  }
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

test("standalone treats a committed empty .agents/ci.ts marker as the usual CI scripts", async () => {
  const marker = ".agents/ci.ts";
  const project = mkdtempSync(join(tmpdir(), "effect-ci-marker-"));
  try {
    mkdirSync(join(project, marker, ".."), { recursive: true });
    writeFileSync(join(project, marker), "");
    writeFileSync(join(project, "package.json"), JSON.stringify({ packageManager: "pnpm@12.8.1", scripts: { dev: "vp dev", lint: "vp lint", build: "vp build" } }));
    const commands: string[] = [];
    await CI.runPromise(standaloneProgram(".").workflow, {
      output: "silent",
      ci: true,
      source: { checkout: Effect.sync(() => CI.Workspace.local(project)) },
      workspaceFileSystem: {
        readFile: (workspace, path) =>
          Effect.sync(() => { try { return readFileSync(join(workspace.cwd, path), "utf8"); } catch { return undefined; } }),
        exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
      },
      executor: { execute: (command) => Effect.sync(() => { commands.push(command.command); return { exitCode: 0, stdout: "", stderr: "" }; }) },
    });
    assert.ok(commands.some(command => command.includes("$r run lint build --format=text")), commands.join("\n"));
  } finally { rmSync(project, { recursive: true, force: true }); }
});

/** The host program on this machine: each host step's commands, with when they ran. Each
 * step has its own copy of `project`, as each has its own Container and checkout on the host.
 * The CLI is this checkout's (the image's /opt/effect-ci), run for real. */
/** The operator's secrets in these tests (EFFECT_CI_SECRET_<NAME> on a real host). */
const hostSecretValues: Record<string, string> = { LP_TOKEN: "lp-host-canary-9b1c" };

const runHost = async (project: string, program: ReturnType<typeof standaloneProgram>,
  exitCode: (stepId: string) => number | undefined = () => undefined,
  prepareStep?: CI.CommandExecutor["prepareStep"],
  stderr: (stepId: string) => string = () => "effect-ci: superseded\n", event: Readonly<Record<string, string>> = {},
  stdout: (stepId: string) => string = () => "", rerun?: CI.RunOptions["rerun"], onAsk?: (title: string) => void) => {
  let runCheckouts = 0;
  const asked: string[] = [], answered: number[] = [];
  const commands: Array<{ readonly stepId: string; readonly command: string; readonly started: number; readonly ended: number;
    readonly secrets: ReadonlyArray<string> }> = [];
  const cli = fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url));
  const copies = new Map<string, string>();
  const checkout = (stepId: string, cwd: string) => {
    let copy = copies.get(stepId);
    if (!copy) {
      copy = mkdtempSync(join(tmpdir(), "effect-ci-host-step-"));
      cpSync(project, copy, { recursive: true });
      copies.set(stepId, copy);
    }
    return cwd.replace(project, copy);
  };
  let failure: unknown;
  // Each step's result, as its Workflow step keeps it.
  let outputs: Readonly<Record<string, unknown>> = {}, attempt: CI.WorkflowAttempt | undefined;
  try {
    await CI.runPromise(program.workflow, {
      onAttempt: ended => { attempt = ended; outputs = ended.outputs; }, ...(rerun ? { rerun } : {}),
      output: "silent",
      ci: true,
      // A person: no to "No?", yes to anything else, after a while to "Later?".
      approval: { request: ({ title }) => Effect.promise(async () => { asked.push(title); onAsk?.(title); if (title === "Later?") await new Promise(done => setTimeout(done, 3_000));
        answered.push(Date.now()); return { decision: title === "No?" ? "rejected" as const : "approved" as const }; }) },
      source: { checkout: Effect.sync(() => { runCheckouts++; return CI.Workspace.local(project); }) },
      // As a Container's snapshot: the step goes on with the files it left, where they were.
      workspacePersistence: { commit: ({ workspace }) => Effect.succeed(workspace), checkpoint: () => Effect.succeed({ provider: "here", value: "" }), restore: ({ checkpoint }) => Effect.succeed(checkpoint.workspace) },
      workspaceFileSystem: {
        readFile: (workspace, path, stepId) =>
          Effect.sync(() => { try { return readFileSync(join(checkout(stepId, workspace.cwd), path), "utf8"); } catch { return undefined; } }),
        exists: (workspace, path, stepId) => Effect.sync(() => existsSync(join(checkout(stepId, workspace.cwd), path))),
      },
      executor: {
        ...(prepareStep ? { prepareStep } : {}),
        execute: ({ command, stepId, workspace, ...request }) => Effect.promise(() => new Promise(resolve => {
          const started = Date.now();
          // As the host does (standalone-worker.ts): a command gets only the secrets it is granted.
          const secrets = (request as { readonly secrets?: ReadonlyArray<string> }).secrets ?? [];
          const granted = Object.fromEntries(secrets.flatMap(name => hostSecretValues[name] ? [[name, hostSecretValues[name]]] : []));
          const code = command.includes(checkRunMarker) && stepId !== "project workflow" ? exitCode(stepId) : undefined;
          if (code !== undefined) {
            commands.push({ stepId, command, started, ended: started, secrets });
            return resolve({ exitCode: code, stdout: stdout(stepId), stderr: stderr(stepId) });
          }
          execFile("/bin/sh", ["-c", command.replaceAll("/workspace", noWorkspace).replaceAll("/opt/effect-ci/src/hosted.ts", cli)], {
            cwd: checkout(stepId, workspace.cwd), encoding: "utf8", timeout: 60_000,
            env: { PATH: process.env.PATH, CHECK_SECONDS: "1", ...event, ...granted, ...(secrets.length ? { EFFECT_CI_ENV: Object.keys(granted).join(",") } : {}) },
          }, (error, stdout, stderr) => {
            commands.push({ stepId, command, started, ended: Date.now(), secrets });
            resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
          });
        })),
      },
    });
  } catch (error) { failure = error; }
  finally { for (const copy of copies.values()) rmSync(copy, { recursive: true, force: true }); }
  return { commands, failure, outputs, attempt, runCheckouts, asked, answered };
};

/** A temporary copy of examples/supersede-by-inputs: check-a reads a/, check-b reads b/. */
const twoChecks = () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-host-checks-"));
  const example = fileURLToPath(new URL("../../../examples/supersede-by-inputs/", import.meta.url));
  mkdirSync(join(project, ".git"));
  for (const file of ["check.mjs", "a/input.txt", "b/input.txt", ".agents/ci.ts"]) {
    mkdirSync(join(project, file, ".."), { recursive: true });
    writeFileSync(join(project, file), readFileSync(join(example, file)));
  }
  return project;
};

test("the host plans a project in one Container, then runs each check in its own, at once", async () => {
  const project = twoChecks();
  try {
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined);
    // `project workflow` plans; each check is a host step of its own, so a Container of its own.
    assert.ok(commands.some(({ stepId, command }) => stepId === "project workflow" && command.includes("GOALS=''")));
    const run = (check: string, target: string) => commands.find(({ stepId, command }) => stepId === check && command.includes(`$r run ${target} `));
    const [a, b] = [run("check-a", "checkA"), run("check-b", "checkB")];
    assert.ok(a && b, commands.map(({ stepId, command }) => `${stepId}: ${command}`).join("\n"));
    assert.ok(a.command.includes(checkRunMarker) && b.command.includes(checkRunMarker));
    assert.ok(a.started < b.ended && b.started < a.ended, "the two checks ran at the same time");
    assert.equal(commands.filter(({ command }) => command.includes("$r run")).length, 2, "nothing ran the whole workflow");
  } finally { rmSync(project, { recursive: true, force: true }); }
});

/** `twoChecks` with a gated deploy in its Push handler, as `gate` writes it. */
const gatedDeploy = (gate: string) => {
  const project = twoChecks();
  writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
const run = (command: string) => function* () { const source = yield* CI.Source; return yield* (yield* source.checkout()).exec(command) }
export const test = CI.step("test", run("node check.mjs a"))
export const deploy = CI.step("deploy", run("echo deployed"))
export default CI.on({
  Push: function* () { yield* test; yield* ${gate} },
  MergeQueue: function* () { yield* test; yield* ${gate} },
  Schedule: function* () { yield* test; yield* ${gate} },
})\n`);
  return project;
};
/** What the push prints of the plan, without why these runs plan in a Container. */
const printed = (outputs: Readonly<Record<string, unknown>>) =>
  eventLines({ type: "step_completed", output: { kind: "value", data: outputs["project workflow"] } }).filter(line => !line.startsWith("planned in a Container"));
const hostEvent = (name: string, ref: string) => CIInternal.eventFromName(name, { provider: "cloudflare", ref });

// proofs ffc8599: the host ran the steps planned before the throw and called it passed. Main landed it with no deploy.
test("a workflow that throws partway through its plan fails the run with its error, and runs nothing", async () => {
  for (const [throws, error] of [["CI.when(CI.Condition.ref('refs/heads/main') as any, deploy as any)", /couldn't be planned, so no check ran: CI\.when expects/],
    ["(() => { throw new Error('half way') })()", /couldn't be planned, so no check ran: .*half way/]] as const) {
    const project = gatedDeploy(throws);
    try {
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, event: hostEvent("push", "refs/heads/main") }));
      assert.match(String(failure), error);
      assert.deepEqual(commands.filter(({ command }) => command.includes("$r run ")), []);
    } finally { rmSync(project, { recursive: true, force: true }); }
  }
});

test("a sandbox plan with an error, or no steps, fails the run too", async () => {
  const nodes = [{ id: "check-a", target: "checkA", dependencies: [], after: [] }];
  for (const planned of [{ plan: { ok: false, error: { code: "CI_WORKFLOW_FAILED", message: "half way" }, plan: { nodes } } },
    { plan: { plan: { nodes }, error: { message: "half way" } } }, { plan: { plan: {} } }, {}, undefined]) {
    const { commands, failure } = await runSandboxed({ planned, reads: [], dirs: [], goals: [] });
    assert.match(String(failure), /couldn't be planned, so no check ran/, JSON.stringify(planned));
    assert.deepEqual(commands, []);
  }
});

test("a gated deploy runs on a push to main, and not on a branch, in the merge queue or on a schedule", async () => {
  const project = gatedDeploy('deploy.pipe(CI.when(CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main"))))');
  try {
    for (const [name, ref, expected, lines] of [["push", "refs/heads/main", ["deploy", "test"], []], ["push", "refs/heads/feature", ["test"], ["deploy: skipped, only on main"]],
      ["merge_group", "refs/heads/effect-ci-queue/main/abc", ["test"], ["deploy: skipped, only on Push and on main"]],
      ["schedule", "refs/heads/main", ["test"], ["deploy: skipped, only on Push"]]] as const) {
      const { commands, failure, outputs } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, event: hostEvent(name, ref) }),
        undefined, undefined, undefined, { EFFECT_CI_EVENT: name, GITHUB_REF: ref });
      assert.equal(failure, undefined, String(failure));
      assert.deepEqual(commands.filter(({ command }) => command.includes("$r run ")).map(({ stepId }) => stepId).sort(), expected, `${name} ${ref}`);
      // What the push prints of it.
      assert.deepEqual(printed(outputs), lines);
    }
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("a merge queue run that reaches no step fails, and says what to add", async () => {
  const queue = hostEvent("merge_group", "refs/effect-ci/queue/main/abc");
  const gate = 'CI.when(CI.Condition.ref("refs/heads/main"))';
  for (const [workflow, line] of [["CI.on({ Push: test })", undefined], ["CI.workflow('w', function* () {})", undefined],
    [`CI.workflow('w', function* () { yield* test.pipe(${gate}); yield* deploy.pipe(${gate}) })`, "test: skipped, only on main"]] as const) {
    const project = gatedDeploy("deploy");
    writeFileSync(join(project, ".agents/ci.ts"), readFileSync(join(project, ".agents/ci.ts"), "utf8").replace(/export default [\s\S]*/, `export default ${workflow}\n`));
    try {
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, event: queue }),
        undefined, undefined, undefined, { EFFECT_CI_EVENT: "merge_group", GITHUB_REF: "refs/effect-ci/queue/main/abc" });
      assert.match(String(failure), /nothing was checked, so nothing lands: .*CI\.on\(\["Push", "MergeQueue"\], checks\)/, workflow);
      if (line) assert.ok(String(failure).includes(line), String(failure));
      assert.deepEqual(commands.filter(({ command }) => command.includes("$r run ")), []);
    } finally { rmSync(project, { recursive: true, force: true }); }
  }
});

test("a project whose effect-ci isn't the host's is told so, and a failed plan names both", async () => {
  for (const [version, throws] of [["0.1.5", false], ["0.1.9", false], ["0.1.5", true]] as const) {
    const project = gatedDeploy(throws ? "(() => { throw new Error('half way') })()" : "deploy");
    try {
      const { failure, outputs } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined,
        { containers: 20, event: hostEvent("push", "refs/heads/main"), versions: async () => ({ host: "0.1.9", project: version }) }));
      const line = `This host runs effect-ci 0.1.9; the project installs ${version}.`;
      if (throws) assert.ok(String(failure).includes(`half way\n${line}`), String(failure));
      else assert.deepEqual(printed(outputs), version === "0.1.9" ? [] : [line]);
    } finally { rmSync(project, { recursive: true, force: true }); }
  }
});

test("the project's effect-ci is its lockfile's", () => {
  const asks = (range: string) => JSON.stringify({ devDependencies: { "effect-ci": range } });
  for (const [range, lock, version] of [
    ["^0.1.0", "importers:\n  .:\n    devDependencies:\n      effect-ci:\n        specifier: ^0.1.0\n        version: 0.1.5(effect@4.0.0)\npackages:\n  effect-ci@0.1.5:\n    resolution: {}\nsnapshots:\n  effect-ci@0.1.5(effect@4.0.0):\n", "0.1.5"],
    ["^0.1.0", '{ "packages": { "node_modules/effect-ci": {\n      "version": "0.1.6",\n', "0.1.6"],
    ["^0.1.0", 'effect-ci@^0.1.0:\n  version "0.1.7"\n', "0.1.7"],
    ["^0.1.0", '"effect-ci@npm:^0.1.0":\n  version: 0.1.7\n', "0.1.7"],
    ["^0.1.0", '    "effect-ci": ["effect-ci@0.1.8", "", {}],\n', "0.1.8"],
    ["0.1.4", "", "0.1.4"], ["^0.1.0", "", undefined], ["workspace:*", "", undefined],
    ["^0.1.0", "  effect-ci@0.1.5:\n  effect-ci@0.1.6:\n", undefined],
  ] as const) assert.equal(projectCliVersion(asks(range), lock), version, `${range} ${lock}`);
});

// Least privilege on the host: a secret reaches only the `effect-ci run` command of a check whose
// steps declare it (CI.env / CI.secret, prerequisites included). No install, plan or other check
// command gets it, so neither does any process they start.
test("a host secret reaches only the check that declares it, and only its effect-ci run command", async () => {
  const project = twoChecks();
  try {
    const ci = join(project, ".agents/ci.ts");
    writeFileSync(ci, readFileSync(ci, "utf8").replace(`  const workspace = yield* checkout

  return yield* workspace.exec("node check.mjs b")`, `  const workspace = yield* checkout
  yield* CI.env("LP_TOKEN")

  return yield* workspace.exec('test "$LP_TOKEN" = lp-host-canary-9b1c && node check.mjs b')`));
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined, String(failure));
    const granted = commands.filter(({ secrets }) => secrets.length).map(({ stepId, command, secrets }) => [stepId, command.includes("$r run checkB "), secrets]);
    assert.deepEqual(granted, [["check-b", true, ["LP_TOKEN"]]]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

// A check a newer commit cancelled (exit 130) fails its run, but the other check runs to the
// end: its result counts for the newer commit, whose run waits for it.
test("a check that fails or is cancelled leaves the run's other checks running to the end", async () => {
  const project = twoChecks();
  try {
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }),
      stepId => stepId === "check-a" ? 130 : undefined);
    assert.ok(failure, "the run fails");
    const b = commands.find(({ stepId, command }) => stepId === "check-b" && command.includes("$r run checkB "));
    assert.ok(b, "check-b finished before the run failed");
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("the host hears how every check ended: passed, reused, failed, cancelled, and which one a check waited for", async () => {
  const project = twoChecks();
  const words: Record<string, readonly [number, string]> = {
    "check-a": [130, "effect-ci: superseded by 0a1b2c3: 'a/input.txt' changed, cancelled; the run for 0a1b2c3 reruns it\n"], "check-b": [130, "Terminated\n"] };
  try {
    const ends = async (exits: Readonly<Record<string, readonly [number, string]>>, reused: ReadonlyArray<string> = []) => {
      const heard: CheckEnd[] = [];
      await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, {
        containers: 20, ended: end => { heard.push(JSON.parse(JSON.stringify(end))); }, reuse: async ({ stepId }) => reused.includes(stepId) }),
        stepId => exits[stepId]?.[0], undefined, stepId => exits[stepId]?.[1] ?? "");
      return Object.fromEntries(heard.map(({ check, ...end }) => [check, end]));
    };
    assert.deepEqual(await ends({}, ["check-b"]), { "check-a": { result: "passed" }, "check-b": { result: "reused" } });
    // The run's error is the failed check's, though the cancelled one ended first.
    const { failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }),
      stepId => stepId === "check-a" ? 130 : stepId === "check-b" ? 1 : undefined, undefined, stepId => stepId === "check-a" ? words["check-a"]![1] : "");
    assert.match(String(failure), /Command failed \(1\)/);
    // Exit 130 with other words is the check's own failure.
    assert.deepEqual(await ends(words), {
      "check-a": { result: "cancelled", why: "superseded by 0a1b2c3: 'a/input.txt' changed" },
      "check-b": { result: "failed", failure: { exitCode: 130, lines: ["Terminated"], target: "checkB" }, debug: { command: "ci ssh check-b" } } });
    // check-b comes after check-a.
    const ci = join(project, ".agents/ci.ts");
    writeFileSync(ci, readFileSync(ci, "utf8").replace("CI.all([checkA, checkB])", "function* () { yield* checkA; yield* checkB }"));
    assert.deepEqual(await ends({ "check-a": [1, "broken"] }), {
      "check-a": { result: "failed", failure: { exitCode: 1, lines: ["broken"], target: "checkA" }, debug: { command: "ci ssh check-a" } }, "check-b": { result: "cancelled", why: "check-a failed" } });
    assert.deepEqual(await ends({}), { "check-a": { result: "passed" }, "check-b": { result: "passed", after: ["check-a"] } });
  } finally { rmSync(project, { recursive: true, force: true }); }
});

/** What `effect-ci run` prints for a failing Vitest suite of 1,000 tests: the failure is in stderr, the end of stdout is noise. */
const longVitest = () => {
  const step = "  check-a │ ", passed = (n: number) => `${step}\u001b[32m✓\u001b[39m src/f${n}.test.ts (17 tests) 9ms\n${step}stdout | src/f${n}.test.ts > case 1\n${step}rendering route ${n} ${"x".repeat(200)}\n`;
  return {
    stdout: `${Array.from({ length: 1000 }, (_, n) => passed(n)).join("")}${step} Test Files  1 failed | 1000 passed (1001)\n${step}      Tests  1 failed | 17000 passed (17001)\n× check-a  2.4s  failed\n`,
    stderr: `${step}\u001b[31m FAIL \u001b[39m src/cart.test.ts > adds the tax\n${step}AssertionError: expected 2 to be 3\n${step} ❯ src/cart.test.ts:6:113\n` +
      `${Array.from({ length: 400 }, (_, n) => `${step}Warning ${n}: an update was not wrapped in act(…)\n`).join("")}Error [CI_COMMAND_FAILED]: Command failed (1): vitest run\n`,
  };
};

test("every check that fails says why: the failing test out of a long output, a silent one, one killed for memory", async () => {
  const project = twoChecks();
  try {
    const long = longVitest();
    const heard = new Map<string, CheckEnd>();
    const run = async (b: readonly [number, string]) => {
      await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, {
        containers: 20, ended: end => { heard.set(end.check, JSON.parse(JSON.stringify(end))); } }),
        stepId => stepId === "check-a" ? 1 : b[0], undefined, stepId => stepId === "check-a" ? long.stderr : b[1], {}, stepId => stepId === "check-a" ? long.stdout : "");
      return checkEndLines(heard.get("check-b")!);
    };
    const silent = await run([3, ""]);
    // Both failed: neither hides the other's reason.
    const a = checkEndLines(heard.get("check-a")!);
    assert.equal(a[0], "× check-a: failed (exit 1)");
    for (const line of ["   FAIL  src/cart.test.ts > adds the tax", "  AssertionError: expected 2 to be 3", "   ❯ src/cart.test.ts:6:113", "        Tests  1 failed | 17000 passed (17001)"])
      assert.ok(a.includes(line), `${line}\n---\n${a.join("\n")}`);
    assert.ok(a.length < 70 && a.join("\n").length < 10_000, `${a.length} lines`);
    assert.ok(!a.some(line => /✓|\u001b|│/.test(line)), a.join("\n"));
    assert.ok(a.includes("  Everything it prints: ci run checkA"));
    assert.deepEqual(silent.slice(0, 3), ["× check-b: failed (exit 3)", "  It printed nothing.", "  Everything it prints: ci run checkB"]);
    // The kernel killed the test runner; `effect-ci run` itself ended with 1.
    const hint = "The step's Container (4 GiB) ran out of memory.";
    assert.deepEqual((await run([1, `Error [CI_COMMAND_FAILED]: Command failed (137): vitest run\n\n${hint}\n`])).slice(0, 3),
      ["× check-b: failed (exit 137)", "  Error [CI_COMMAND_FAILED]: Command failed (137): vitest run", `  ${hint}`]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("whether a check installed, and why, comes from the host's install command", () => {
  assert.deepEqual(installedBy("dependencies: from the project's image, no install (2 ms for its own scripts)\n"), { dependencies: "ready" });
  assert.deepEqual(installedBy("dependencies: installing here: no image has these dependencies yet; one is built when they land on the default branch\ninstalled in 900 ms\n"),
    { dependencies: "installed", why: "no image has these dependencies yet" });
  assert.deepEqual(installedBy("installed in 900 ms\n"), { dependencies: "installed" });
});

// A check's Container is billed until it stops; left alone it idles ~26 s after its last
// command (COST-1). The host frees it as soon as the check's step ends, pass or fail.
test("the host frees each check's Container as soon as the check ends, passed or failed", async () => {
  const project = twoChecks();
  try {
    const released: Array<{ readonly stepId: string; readonly at: number }> = [];
    const { commands } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, {
      containers: 20, releaseCheck: async stepId => { released.push({ stepId, at: Date.now() }); } }),
      stepId => stepId === "check-a" ? 1 : undefined);
    assert.deepEqual(released.map(({ stepId }) => stepId).sort(), ["check-a", "check-b"]);
    for (const { stepId, at } of released) {
      const last = Math.max(...commands.filter(command => command.stepId === stepId).map(({ ended }) => ended));
      assert.ok(at >= last, `${stepId} was freed after its last command`);
    }
  } finally { rmSync(project, { recursive: true, force: true }); }
});

// COST-1: the host's Containers default to 4 GiB; a check with `CI.container` around its step gets its own size.
test("a check's Container gets the memory its step asks for; the others keep the host default", async () => {
  const project = twoChecks();
  try {
    const ci = join(project, ".agents/ci.ts");
    writeFileSync(ci, readFileSync(ci, "utf8").replace(`return yield* workspace.exec("node check.mjs b")
})`, `return yield* workspace.exec("node check.mjs b")
}).pipe(Effect.provide(CI.container({ memory: "6 GiB" })))`).replace(/^/, 'import * as Effect from "effect/Effect"\n'));
    const prepared = new Map<string, string | undefined>();
    const { failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }),
      undefined, (stepId, container) => { prepared.set(stepId, container?.memory); });
    assert.equal(failure, undefined, String(failure));
    assert.equal(prepared.get("check-b"), "6 GiB");
    assert.equal(prepared.get("check-a"), undefined);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("a zero-config project's scripts run as checks of their own on the host", async () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-host-zero-config-"));
  try {
    const example = fileURLToPath(new URL("../../../examples/zero-config/", import.meta.url));
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, "app"));
    for (const file of ["package.json", "package-lock.json", "app/index.js"]) writeFileSync(join(project, file), readFileSync(join(example, file)));
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined);
    // The usual scripts it has: lint, test and build (not format), each in its own Container.
    assert.ok(commands.some(({ stepId, command }) => stepId === "project workflow" && command.includes("GOALS='lint test build'")));
    assert.deepEqual(commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId).sort(), ["build", "lint", "test"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

// Planned in a Container: this host has no plan sandbox, which refuses the last three.
test("a workflow in ci.ts, ci.mts, ci.js or ci.mjs is asked for its own steps, not for the project's scripts", async () => {
  for (const extension of ["ts", "mts", "js", "mjs"]) {
    const project = mkdtempSync(join(tmpdir(), "effect-ci-host-other-workflow-"));
    try {
      for (const folder of [".git", ".agents"]) mkdirSync(join(project, folder));
      writeFileSync(join(project, "package.json"), JSON.stringify({ name: "other", type: "module", scripts: { check: "exit 1" } }));
      writeFileSync(join(project, "package-lock.json"), JSON.stringify({ name: "other", lockfileVersion: 3, packages: {} }));
      writeFileSync(join(project, `.agents/ci.${extension}`), `import * as CI from "@effect-ci/ci"
export const unit = CI.step("unit", function* () { yield* (yield* CI.workspace).exec("echo unit") })
export default CI.on({ Push: unit })
`);
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, event: hostEvent("push", "refs/heads/main") }));
      assert.equal(failure, undefined, `${extension}: ${String(failure)}`);
      assert.deepEqual(commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId), ["unit"], extension);
    } finally { rmSync(project, { recursive: true, force: true }); }
  }
});

test("a project without dependencies needs no lockfile; one with a dependency and no lockfile is told so", async () => {
  const run = async (manifest: object, authored = true) => {
    const project = twoChecks();
    try {
      if (!authored) rmSync(join(project, ".agents"), { recursive: true });
      writeFileSync(join(project, "package.json"), JSON.stringify(manifest));
      return await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    } finally { rmSync(project, { recursive: true, force: true }); }
  };
  const example = JSON.parse(readFileSync(new URL("../../../examples/supersede-by-inputs/package.json", import.meta.url), "utf8")) as object;
  for (const [manifest, authored, ids] of [[example, true, ["check-a", "check-b"]], [{ ...example, devDependencies: {} }, true, ["check-a", "check-b"]],
    [{ packageManager: "npm@11.0.0" }, true, ["check-a", "check-b"]], [{ scripts: { test: "node check.mjs a" } }, false, ["test"]]] as const) {
    const { commands, failure } = await run(manifest, authored);
    assert.equal(failure, undefined, `${JSON.stringify(manifest)}: ${failure}`);
    assert.deepEqual(commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId).sort(), ids);
    assert.ok(!commands.some(({ command }) => /installing here|npm ci/.test(command)), "said or ran an install");
  }
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const { commands, failure } = await run({ ...example, [field]: { ms: "2.1.3" } });
    assert.match(String(failure), /Could not detect a JavaScript package manager from packageManager or a lockfile/, field);
    assert.ok(!commands.some(({ command }) => command.includes("$r run")), field);
  }
});

// A landed run with nothing to run starts no Container: it used to spend ~21 s on a `pnpm install`
// of its own (#821), to leave a snapshot that a large node_modules never even gets.
test("a landed run whose checks all reused installs nothing; one that runs a check installs only for it", async () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-host-installed-"));
  try {
    const example = fileURLToPath(new URL("../../../examples/zero-config/", import.meta.url));
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, "app"));
    for (const file of ["package.json", "package-lock.json", "app/index.js"]) writeFileSync(join(project, file), readFileSync(join(example, file)));
    const installs = async (reused: (stepId: string) => boolean) => {
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined,
        { containers: 20, reuse: async ({ stepId }) => reused(stepId) }));
      assert.equal(failure, undefined, String(failure));
      return commands.filter(({ stepId, command }) => stepId !== "project workflow" && command.startsWith("# effect-ci install")).map(({ stepId }) => stepId);
    };
    assert.deepEqual(await installs(() => true), []);
    assert.deepEqual(await installs(stepId => stepId !== "test"), ["test"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

// PERF-PLAN: the CLI resolves @effect-ci/ci and effect from its own copy, so most workflows plan
// without the project's dependencies. The plan's Container installs only when planning needs it;
// each check still installs in its own Container.
const planCommands = (commands: ReadonlyArray<{ readonly stepId: string; readonly command: string }>) =>
  commands.filter(({ stepId }) => stepId === "project workflow")
    .map(({ command }) => command.startsWith("# effect-ci install") ? "install" : command.includes("EFFECT_CI_PLAN") ? "plan" : "other");

test("the host plans a project before installing it: a plan that needs no dependencies installs nothing", async () => {
  const project = mkdtempSync(join(tmpdir(), "effect-ci-host-plan-first-"));
  try {
    const example = fileURLToPath(new URL("../../../examples/zero-config/", import.meta.url));
    mkdirSync(join(project, ".git"));
    mkdirSync(join(project, "app"));
    for (const file of ["package.json", "package-lock.json", "app/index.js"]) writeFileSync(join(project, file), readFileSync(join(example, file)));
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined);
    assert.deepEqual(planCommands(commands), ["plan"]);
    // Each check still installs in its own Container.
    for (const check of ["build", "lint", "test"])
      assert.ok(commands.some(({ stepId, command }) => stepId === check && command.startsWith("# effect-ci install")), check);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("a workflow that imports the project's dependencies installs them, then plans again", async () => {
  const project = twoChecks();
  try {
    // .agents/ci.ts names check-a's target through a dependency only `npm ci` provides.
    mkdirSync(join(project, "dep"));
    writeFileSync(join(project, "dep/package.json"), JSON.stringify({ name: "dep", version: "1.0.0", type: "module", exports: "./index.js" }));
    writeFileSync(join(project, "dep/index.js"), `export const command = "node check.mjs a"\n`);
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "p", private: true, type: "module", dependencies: { dep: "file:dep" } }));
    writeFileSync(join(project, "package-lock.json"), JSON.stringify({ name: "p", lockfileVersion: 3, requires: true, packages: {
      "": { name: "p", dependencies: { dep: "file:dep" } }, dep: { version: "1.0.0" }, "node_modules/dep": { resolved: "dep", link: true } } }));
    const ci = join(project, ".agents/ci.ts");
    writeFileSync(ci, `import { command } from "dep"\n` + readFileSync(ci, "utf8").replace(`workspace.exec("node check.mjs a")`, "workspace.exec(command)"));
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined, String(failure));
    assert.deepEqual(planCommands(commands), ["plan", "install", "plan"]);
    assert.deepEqual(commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId).sort(), ["check-a", "check-b"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

// The plan is the host's (provider cloudflare), as each check's `effect-ci run` is: not a local
// run, whose `git status` reads every file and so made the traced plan depend on the whole tree.
test("the host plans as the host workspace, as its checks run", async () => {
  const project = twoChecks();
  try {
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined);
    const plan = commands.find(({ stepId, command }) => stepId === "project workflow" && command.includes("EFFECT_CI_PLAN"));
    assert.ok(plan?.command.includes("EFFECT_CI_HOST_WORKSPACE=1"), String(plan?.command));
  } finally { rmSync(project, { recursive: true, force: true }); }
});

/** The checks the host makes of a ci.ts with this workflow and these exports. */
const checksOf = async (body: () => Generator<any, any, any>, steps: Readonly<Record<string, unknown>>, event?: readonly [name: string, ref: string]) =>
  plannedChecks(JSON.parse(JSON.stringify(await planProgram({ default: CI.workflow("ci", body), ...steps }, [], process.cwd(), event && { name: event[0], ref: event[1] }))),
    event && CIInternal.eventFromName(event[0], { provider: "cloudflare", ref: event[1] }));
const running = (command: string, ...before: ReadonlyArray<Effect.Effect<any, any, any>>) => function* (): Generator<any, any, any> {
  for (const step of before) yield* step;
  yield* (yield* (yield* CI.Source).checkout()).exec(command);
};

test("a project's checks are the steps its workflow asks for itself; ordering, secrets and rollbacks hold", async () => {
  const install = CI.step("install", running("install"));
  const lint = CI.step("lint", running("lint", install)), test = CI.step("unit tests", running("test", install));
  const build = CI.step("build", function* () { yield* install; yield* CI.secret("NPM_TOKEN"); });
  const deploy = CI.step("deploy", function* () { yield* build; yield* CI.secret("CLOUDFLARE_API_TOKEN"); }).pipe(CI.rollback(CI.step<void>("restore", function* () {})));
  const e2e = CI.step("e2e", running("e2e", build)), steps = { lint, test, build, deploy, e2e };
  const workflow = function* () { yield* CI.all([lint, test]); yield* deploy; yield* CI.optional(e2e); };
  const deploys = { target: "deploy", id: "deploy", stepId: "deploy", after: ["lint", "unit tests"], secrets: ["CLOUDFLARE_API_TOKEN", "NPM_TOKEN"], followed: true };
  const tests = [{ target: "lint", id: "lint", stepId: "lint", after: [], secrets: [], followed: true }, { target: "test", id: "unit tests", stepId: "unit tests", after: [], secrets: [], followed: true }];
  const last = { target: "e2e", id: "e2e", stepId: "e2e", after: ["deploy"], recovers: "own", secrets: ["NPM_TOKEN"] };
  // What a step needs counts for its secrets too: one `effect-ci run deploy` runs build on its way.
  // A check that isn't exported runs by its id.
  assert.deepEqual(await checksOf(workflow, { lint, test, deploy }), [...tests, deploys, { ...last, byId: true, loaded: true }]);
  // The workflow gives it more, or one that runs with it: the CLI finds it in the workflow again.
  const undo = CI.step("undo", running("undo"));
  for (const more of [e2e.pipe(CI.rollback(undo)), CI.always(e2e)]) assert.deepEqual((await checksOf(function* () { yield* more; }, {}))?.map(({ byId, loaded }) => [byId, loaded]), [[true, undefined]]);
  assert.deepEqual(await checksOf(workflow, steps), [...tests, deploys, last]);
  // One the workflow makes while it runs can't run by itself: the whole workflow runs instead.
  assert.equal(await checksOf(function* () { yield* lint; yield* CI.step("late", running("late")); }, { lint }), undefined);
  // A project action named like a host step keeps its target, under another step name.
  const checkout = CI.step("checkout", running("mine"));
  assert.deepEqual((await checksOf(function* () { yield* checkout; }, { checkout }))?.map(check => [check.target, check.stepId]), [["checkout", "checkout (check)"]]);
  assert.equal(plannedChecks({ plan: { ok: false, error: { code: "CI_UNKNOWN_TARGET" } } }), undefined);
});

test("a step the run's event skips (CI.when) is no check: a gated deploy runs only on main pushes", async () => {
  const tests = CI.step("test", running("test")), deploy = CI.step("deploy", running("deploy", tests));
  const body = function* () { yield* tests; yield* deploy.pipe(CI.when(CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main")))); };
  const checks = async (...event: readonly [string, string]) => (await checksOf(body, { test: tests, deploy }, event))?.map(check => check.target);
  assert.deepEqual(await checks("push", "refs/heads/main"), ["deploy"]);
  assert.deepEqual(await checks("push", "refs/heads/feat"), ["test"]);
  assert.deepEqual(await checks("merge_group", "refs/heads/effect-ci-queue/main/abc"), ["test"]);
  assert.deepEqual(await checks("schedule", "refs/heads/main"), ["test"]);
});

test("a check waits for what's ahead of a step the event skips, and for what that step yields", async () => {
  const { planProgram } = await import("./plan-runtime.ts");
  const run = (command: string) => function* () { yield* (yield* CI.workspace).exec(command); };
  const [tests, build, deploy] = ["tests", "build", "deploy"].map(id => CI.step(id, run(id))) as any[];
  const nightly = CI.step("nightly", run("nightly")), full = CI.step("full", function* () { yield* tests; yield* run("full")(); });
  const nightlyOnly = CI.when(CI.Condition.event("Schedule"));
  const smoke = CI.step("smoke", function* () { yield* tests; yield* run("smoke")(); });
  const canary = CI.step("canary", function* () { yield* CI.optional(deploy); yield* run("canary")(); });
  const checks = async (body: () => Generator<any, any, any>) => {
    const planned = JSON.parse(JSON.stringify(await planProgram({ default: CI.workflow("ci", body), tests, nightly, full, build, deploy, smoke, canary }, [], process.cwd(), { name: "push", ref: "refs/heads/main" })));
    return plannedChecks(planned, CIInternal.eventFromName("push", { provider: "cloudflare", ref: "refs/heads/main" }))!;
  };
  const after = async (body: () => Generator<any, any, any>, target = "deploy") => (await checks(body)).find(check => check.target === target)?.after;
  assert.deepEqual(await after(function* () { yield* tests; yield* nightly.pipe(nightlyOnly); yield* deploy; }), ["tests"]);
  assert.deepEqual(await after(function* () { yield* tests; yield* nightly.pipe(nightlyOnly); yield* build.pipe(nightlyOnly); yield* deploy; }), ["tests"]);
  assert.deepEqual(await after(function* () { yield* tests; yield* full.pipe(nightlyOnly); yield* deploy; }), ["tests"]);
  // `canary` runs the deploy and may go on without it, but the workflow may not: `canary` fails then too, so it ships once.
  const shipsIn = (await checks(function* () { yield* tests; yield* canary; yield* deploy; })).map(check => [check.target, check.after, check.needs]);
  assert.deepEqual(shipsIn, [["tests", [], undefined], ["canary", ["tests"], ["deploy"]]]);
  // `smoke` runs `tests` too, but after the deploy: `tests` is a check of its own.
  assert.deepEqual((await checks(function* () { yield* tests; yield* deploy; yield* smoke; })).map(check => [check.target, check.after]),
    [["tests", []], ["deploy", ["tests"]], ["smoke", ["deploy"]]]);
});

// The plan orders a step where it is first used: here in a step the event skips, or one that may go on without it.
test("a check started late still waits for what's ahead of the step that used it first", async () => {
  const checks = async (top: ReadonlyArray<string>, steps: Readonly<Record<string, ReadonlyArray<string>>>) => {
    const { planProgram } = await import("./plan-runtime.ts"), made: Record<string, any> = {};
    const use = (text: string) => { const [id, how] = text.split("|"); return how === "optional" ? CI.optional(made[id!]) : how ? made[id!].pipe(CI.when(CI.Condition.event("Schedule"))) : made[id!]; };
    for (const id of Object.keys(steps).reverse()) made[id] = CI.step(id, function* (): any { for (const each of steps[id]!) yield* use(each); });
    const planned = JSON.parse(JSON.stringify(await planProgram({ default: CI.workflow("ci", function* (): any { for (const each of top) yield* use(each); }), ...made }, [], process.cwd(), { name: "push", ref: "refs/heads/main" })));
    return plannedChecks(planned, hostEvent("push", "refs/heads/main"))!;
  };
  const plan = async (...shape: Parameters<typeof checks>) => Object.fromEntries((await checks(...shape)).map(check => [check.stepId, check.after]));
  const needs = async (...shape: Parameters<typeof checks>) => Object.fromEntries((await checks(...shape)).map(check => [check.stepId, [check.after, check.needs ?? []]]));
  // `ship` runs the deploy, and fails with it: the workflow asks for it too, so it ships once.
  assert.deepEqual(await plan(["all|night", "ship", "deploy", "after"], { all: ["ship", "after"], ship: ["approve", "build", "deploy|optional", "build"], approve: ["build"], deploy: [], build: [], after: [] }), { ship: [], after: ["ship"] });
  // Only an optional check runs `tests`, through `pack`: it needs them, so their failure still fails the run.
  assert.deepEqual(await needs(["tests", "report|optional", "deploy"], { report: ["pack"], pack: ["tests"], tests: [], deploy: [] }), { report: [[], ["tests"]], deploy: [["report"], []] });
  // The workflow never asks for the deploy itself, so it is no check.
  assert.deepEqual(await plan(["approve", "canary|optional", "release", "verify"], { approve: [], canary: ["release|optional"], release: ["deploy|optional", "verify"], deploy: [], verify: [] }), { approve: [], canary: ["approve"] });
  assert.deepEqual(await plan(["approve", "tells", "again"], { approve: [], tells: ["deploy|optional", "notify"], again: ["deploy"], deploy: [], notify: [] }), { approve: [], tells: ["approve"], again: ["tells"] });
});

{
  // How often the yes ships: each check that uses the deploy runs it again in its own Container.
  const workflows = {
    "yield* nightly.pipe(night); yield* approve; yield* deploy": 1,
    "yield* approve; yield* release; yield* deploy": 1,
    "yield* approve; yield* canary; yield* deploy": 1,
    "yield* approve; yield* tells; yield* again": 2,
    "yield* approve; yield* CI.all([CI.optional(again), deploy.pipe(night)]); yield* deploy": 1,
    // These ask again after they shipped. What passed before the question doesn't ship again after the yes.
    "yield* approve; yield* shipsFirst": 1,
    "yield* approve; yield* asksAgain; yield* deploy": 1,
  };
  for (const [workflow, ships] of Object.entries(workflows)) test(`a deploy never starts before its approval, wherever else the workflow uses it: ${workflow}`, async () => { await Promise.all(["Later?", "No?", "a failing test"].map(async title => {
    const project = mkdtempSync(join(tmpdir(), "effect-ci-approve-")), shipped = `${project}-shipped`;
    try {
      mkdirSync(join(project, ".git")); mkdirSync(join(project, ".agents"));
      writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
const night = CI.when(CI.Condition.event("Schedule"))
const run = command => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
export const approve = CI.step("approve", ${title === "a failing test" ? 'run("exit 1")' : `function* () { yield* CI.approval({ title: "${title}" }) }`})
export const deploy = CI.step("deploy", run("date +%s >> ${shipped}"))
export const nightly = CI.step("nightly", function* () { yield* deploy })
export const release = CI.step("release", function* () { yield* deploy.pipe(night) })
export const canary = CI.step("canary", function* () { yield* CI.optional(deploy) })
export const notify = CI.step("notify", run("true"))
export const tells = CI.step("tells", function* () { yield* CI.optional(deploy); yield* notify })
export const again = CI.step("again", function* () { yield* deploy; yield* run("true")() })
export const asksAgain = CI.step("asksAgain", function* () { yield* canary; yield* approve })
export const shipsFirst = CI.step("shipsFirst", function* () { yield* deploy; yield* approve })
export default CI.workflow("ci", function* () { ${workflow} })
`);
      const { failure, asked, answered } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, event: hostEvent("push", "refs/heads/main") }),
        undefined, undefined, undefined, { EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main" });
      assert.deepEqual([...new Set(asked)], title === "a failing test" ? [] : [title], workflow);
      assert.equal(failure === undefined, title === "Later?", `${workflow}, ${title}: ${failure}`);
      const times = existsSync(shipped) ? readFileSync(shipped, "utf8").trim().split("\n").map(Number) : [];
      assert.equal(times.length, title === "Later?" ? ships : 0, `${workflow}, ${title}`);
      assert.ok(times.every(time => time >= Math.floor(answered[0]! / 1000)), `${workflow}: shipped before the yes`);
    } finally { rmSync(project, { recursive: true, force: true }); rmSync(shipped, { force: true }); }
  })); });
}

test("a landing that deploys runs 0 checks in the deploy's Container: the deploy runs after the checks, not with them", async () => {
  // .agents/ci.ts's Push handler. Its checks are their own (reused from the queue run's receipts); were they what the
  // deploy needs, its one Container would run every untraced test again.
  const install = CI.step("install", running("install")), build = CI.step("build", running("build", install));
  const tests = CI.step("test", function* () { yield* install; yield* (yield* (yield* CI.Source).checkout()).exec("node --test", { trace: false }); });
  const deployHost = CI.step("deploy host", running("deploy", install));
  const checks = await checksOf(function* () { yield* CI.all([build, tests]); yield* deployHost.pipe(CI.when(CI.Condition.ref("refs/heads/main"))); },
    { build, test: tests, deployHost }, ["push", "refs/heads/main"]);
  assert.deepEqual(checks?.map(check => [check.target, check.after, check.untraced ?? false]),
    [["build", [], false], ["test", [], true], ["deployHost", ["build", "test"], false]]);
});

// Else lint and build would run twice: by themselves, and in the deploy's Container.
test("a deploy that starts with the same CI.all as the workflow runs it once, unless something there has to wait", async () => {
  const [lint, build, approve] = ["lint", "build", "approve"].map(id => CI.step(id, running(id))) as any[];
  const deploy = CI.step("deploy", function* () { yield* CI.all([lint, build]); yield* running("deploy")(); }), steps = { lint, build, approve, deploy };
  const checks = async (body: () => Generator<any, any, any>) => (await checksOf(body, steps))?.map(check => [check.target, check.after, check.needs]);
  assert.deepEqual(await checks(function* () { yield* CI.all([lint, build]); yield* deploy; }), [["deploy", [], ["lint", "build"]]]);
  // The build waits for lint here, which the deploy's own `CI.all` wouldn't.
  assert.deepEqual(await checks(function* () { yield* lint; yield* deploy; }), [["lint", [], undefined], ["deploy", ["lint"], undefined]]);
  assert.deepEqual((await checks(function* () { yield* lint; yield* build; yield* deploy; }))?.[0], ["lint", [], undefined]);
});

test("a plan says which CI.image it needs, so the run starts again in that image before running anything", () => {
  const message = 'CI_IMAGE_REQUIRED: this workflow runs in the host\'s "image-da9a5838c418" image (.agents/ci/deploy-host.Dockerfile), not "default"';
  const asked = imageAsked({ plan: { ok: false, error: { code: "CI_WORKFLOW_FAILED", message } } });
  assert.equal(asked, message);
  assert.deepEqual(requiredImage(asked!), { image: "image-da9a5838c418", path: ".agents/ci/deploy-host.Dockerfile" });
  assert.equal(imageAsked({ plan: { ok: true, plan: { nodes: [] } } }), undefined);
  assert.equal(imageAsked({ plan: { ok: false, error: { code: "CI_UNKNOWN_TARGET", message: "no such target" } } }), undefined);
});

test("a check that runs a CI.always step, its own or on its way, is marked: the host never reuses its pass", async () => {
  const smoke = CI.step("smoke", running("smoke")).pipe(CI.always);
  const ship = CI.step("ship", function* () { yield* smoke; });
  const lint = CI.step("lint", function* () {});
  assert.deepEqual((await checksOf(function* () { yield* CI.all([ship, lint]); }, { ship, lint }))?.map(check => [check.target, check.always ?? false]).sort(),
    [["lint", false], ["ship", true]]);
});

test("a check asks for the most memory any step it runs asks for, prerequisites included", async () => {
  const sized = (memory: CI.ContainerSize["memory"]) => Effect.provide(CI.container({ memory }));
  const install = CI.step("install", running("install")).pipe(sized("2 GiB"));
  const steps = { lint: CI.step("lint", running("lint", install)), test: CI.step("test", running("test", install)).pipe(sized("6 GiB")), docs: CI.step("docs", running("docs", install)).pipe(sized("64 GiB")) };
  const checks = await checksOf(function* () { yield* CI.all(Object.values(steps)); }, steps);
  // lint inherits install's 2 GiB; docs is clamped to 12 GiB.
  assert.deepEqual(checks?.map(check => [check.target, check.container?.memory]), [["lint", "2 GiB"], ["test", "6 GiB"], ["docs", "12 GiB"]]);
});

test("a workflow that runs whole doesn't start with too little memory for one of its steps", async () => {
  for (const [memory, runs] of [["8 GiB", false], ["4 GiB", true]] as const) {
    const project = twoChecks();
    writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
const run = (command: string) => Effect.gen(function* () { const source = yield* CI.Source; return yield* (yield* source.checkout()).exec(command) })
const test = CI.step("test", () => run("echo tested"))
export default CI.on({ Push: () => CI.always(test.pipe(Effect.andThen(run("echo extra")), Effect.provide(CI.container({ memory: "${memory}" })))) })\n`);
    try {
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
      if (runs) assert.equal(failure, undefined);
      else assert.match(String(failure), /no check ran: step test asks for 8 GiB, but/);
      assert.equal(commands.some(({ command }) => command.includes("$r run")), runs);
    } finally { rmSync(project, { recursive: true, force: true }); }
  }
});

test("standalone rejects shell syntax and ambiguous goal lists before workspace execution", () => {
  for (const targets of [["--help"], ["notes; echo unsafe"], ["notes", "notes"], Array(17).fill("notes")]) {
    assert.throws(() => standaloneProgram(".", targets), /Invalid project goals/);
  }
});


test("the app package includes deployment sources without private config or generated runtimes", () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-app-package-"));
  try {
    execFileSync("pnpm", ["pack", "--pack-destination", directory], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "pipe",
    });
    const files = execFileSync("tar", ["-tzf", join(directory, "effect-ci-app-0.0.0.tgz")], { encoding: "utf8" }).trim().split("\n");
    for (const file of files) {
      assert.doesNotMatch(file, /(?:^|\/)(?:\.env[^/]*|[^/]*\.env|\.npmrc|\.git|\.standalone-runtime[^/]*)(?:\/|$)/);
    }
    for (const file of ["infrastructure.ts", "host-profile.ts", "host-source.ts", "src/standalone-worker.ts"]) {
      assert.ok(files.includes(`package/${file}`), `Missing deployment source: ${file}`);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("the host's global CLI gets the local-isolate peers at the versions local checks lock", () => {
  const { dependencies } = JSON.parse(readFileSync(fileURLToPath(new URL("../../../packages/cloudflare-dynamic-worker/package.json", import.meta.url)), "utf8"));
  assert.deepEqual([...localIsolatePeers], ["esbuild", "miniflare"].map(name => `${name}@${dependencies[name]}`));
  assert.match(selfHostContainerOptions().setupCommand, /npm install --global .*esbuild@.* miniflare@/);
});

test("a host run reports its passing checks for receipts from a monorepo subfolder, as from the root", async () => {
  const repository = mkdtempSync(join(tmpdir(), "effect-ci-host-evidence-"));
  // Stands in for the CLI: it writes one evidence line where the host said to.
  const cli = join(repository, ".git/fake-cli.sh");
  try {
    mkdirSync(join(repository, ".git"));
    writeFileSync(cli, `printf '{"check":"lint"}\\n' >> "$EFFECT_CI_HOST_EVIDENCE"\n`);
    for (const root of [".", "packages/a"]) {
      const project = join(repository, root);
      mkdirSync(join(project, ".agents"), { recursive: true });
      writeFileSync(join(project, ".agents/ci.ts"), "export default {}\n");
      const reports: string[] = [];
      await CI.runPromise(standaloneProgram(root, [], undefined, undefined, undefined, undefined,
        async lines => { reports.push(lines); }).workflow, {
        output: "silent",
        ci: true,
        source: { checkout: Effect.sync(() => CI.Workspace.local(repository)) },
        workspaceFileSystem: {
          readFile: (workspace, path) =>
            Effect.sync(() => { try { return readFileSync(join(workspace.cwd, path), "utf8"); } catch { return undefined; } }),
          exists: (workspace, path) => Effect.sync(() => existsSync(join(workspace.cwd, path))),
        },
        executor: {
          execute: (command) => Effect.sync(() => {
            try {
              execFileSync("/bin/sh", ["-c", command.command.replaceAll("/workspace", noWorkspace).replace("$r run", `sh ${cli}`)], { cwd: command.workspace.cwd, stdio: "pipe" });
              return { exitCode: 0, stdout: "", stderr: "" };
            } catch (error) {
              return { exitCode: 1, stdout: "", stderr: String((error as { stderr?: unknown }).stderr) };
            }
          }),
        },
      });
      assert.deepEqual(reports, ['{"check":"lint"}\n'], root);
    }
  } finally { rmSync(repository, { recursive: true, force: true }); }
});

// A check runs as itself. A workflow that ends in it may skip it, let it fail, or do something else.
{
  const head = `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
const sh = (command: string) => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
export const lint = CI.step("lint", sh("true"))
`;
  const unitTests = `const unitTests = CI.step("unit-tests", sh("exit 7"))\n`, scheduled = `CI.when(CI.Condition.event("Schedule"))`;
  const all = `export default CI.workflow("ci", function* () { yield* CI.all([lint, unitTests]) })\n`;
  const nightly = (body: string) => `export const nightly = CI.workflow("nightly", function* () { ${body} })\n`;
  // The tests come first: what comes after them never starts.
  const pack = (body: string) => `export const pack = CI.step("pack", function* () { yield* ${body} })\nexport default CI.workflow("ci", function* () { yield* unitTests; yield* pack })\n`;
  const cases: Readonly<Record<string, readonly [ci: string, ran: string]>> = {
    "a workflow skips it": [`export ${unitTests}${nightly(`yield* unitTests.pipe(${scheduled})`)}${all}`, "run unitTests"],
    "a workflow lets it fail": [`export ${unitTests}${nightly("yield* CI.optional(unitTests)")}${all}`, "run unitTests"],
    "a workflow catches it": [`export ${unitTests}${nightly("yield* unitTests.pipe(Effect.catch(() => Effect.void))")}${all}`, "run unitTests"],
    // Asked for twice: it runs, and its failure counts, when either way says so.
    "asked for plainly and only on a schedule": [`export ${unitTests}export default CI.workflow("ci", function* () { yield* unitTests.pipe(${scheduled}); yield* unitTests })\n`, "run unitTests"],
    "asked for on a push and on a schedule": [`export ${unitTests}export default CI.workflow("ci", function* () { yield* unitTests.pipe(CI.when(CI.Condition.event("Push"))); yield* unitTests.pipe(${scheduled}) })\n`, "run unitTests"],
    "another step skips it": [`export ${unitTests}${pack(`unitTests.pipe(${scheduled})`)}`, "run unitTests"],
    // `pack` runs it, and fails with it: the workflow asked for it itself.
    "another step lets it fail": [`export ${unitTests}${pack("CI.optional(unitTests)")}`, "run --step='pack' --needs='unit-tests'"],
    // Not exported: it runs by its id.
    "only a workflow holds it": [`${unitTests}${nightly(`yield* unitTests.pipe(${scheduled})`)}${all}`, "run --step='unit-tests'"],
    "another step has its name": [`${unitTests}export const quick = CI.step("unit-tests", sh("true"))\n${all}`, "run --step='unit-tests'"],
  };
  for (const [name, [ci, ran]] of Object.entries(cases)) for (const sandbox of [false, true]) test(`a failing check fails the run, whatever else ci.ts exports around it: ${name}, planned in ${sandbox ? "the sandbox" : "a Container"}`, async () => {
    const project = mkdtempSync(join(tmpdir(), "effect-ci-itself-"));
    // Here, so its imports resolve as this test's do.
    const module = new URL(`./.itself-${process.pid}-${randomUUID()}.ts`, import.meta.url), cwd = process.cwd();
    try {
      mkdirSync(join(project, ".git")); mkdirSync(join(project, ".agents"));
      writeFileSync(join(project, ".agents/ci.ts"), head + ci);
      writeFileSync(module, head + ci);
      // Before the run, as the sandbox loads it: a step made during a run is the workflow's own.
      const loaded = await import(module.href);
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20,
        ...(sandbox ? { planInIsolate: async () => ({ planned: JSON.parse(JSON.stringify(await planProgram(loaded, [], project))), reads: [], dirs: [], goals: [] }) } : {}) }));
      const where = `${name}, planned in ${sandbox ? "the sandbox" : "a Container"}`;
      assert.notEqual(failure, undefined, where);
      assert.ok(commands.some(({ command }) => command.includes(`$r ${ran}`)) && !commands.some(({ command }) => /\$r run (nightly|quick|pack)/.test(command)),
        `${where}: ${commands.map(({ command }) => /\$r run[^-]*/.exec(command)?.[0]).join("|")}`);
    } finally { process.chdir(cwd); rmSync(module, { force: true }); rmSync(project, { recursive: true, force: true }); }
  });
}

// Before, a ci.ts that exports nothing ran whole: its tests ran beside the deploy, with its secret.
test("checks nobody exported each run alone, and only the step that declares a secret gets it", async () => {
  const ci = `import * as CI from "@effect-ci/ci"
const sh = (command: string) => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
const tests = CI.step("unit tests", sh('test -z "$LP_TOKEN"'))
const deploy = CI.step("it's live", function* () { yield* CI.env("LP_TOKEN"); yield* sh('test "$LP_TOKEN" = lp-host-canary-9b1c')() })
export default CI.workflow("ci", function* () { yield* tests; yield* deploy })
`;
  const project = mkdtempSync(join(tmpdir(), "effect-ci-alone-"));
  try {
    mkdirSync(join(project, ".git")); mkdirSync(join(project, ".agents")); writeFileSync(join(project, ".agents/ci.ts"), ci);
    const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
    assert.equal(failure, undefined, String(failure));
    const checks = commands.filter(({ command }) => command.includes("$r run"));
    assert.deepEqual(checks.map(({ stepId, secrets }) => [stepId, secrets]), [["unit tests", []], ["it's live", ["LP_TOKEN"]]]);
    assert.ok(checks[0]!.ended <= checks[1]!.started);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

{
  const approve = (title: string) => `CI.approval({ title: "${title}" })`;
  for (const [name, body] of [
    ["a step", (title: string) => `const approve = CI.step("approve", function* () { yield* ${approve(title)} })\nexport default CI.workflow("ci", function* () { yield* approve; yield* deploy })`],
    ["the workflow's own", (title: string) => `export default CI.workflow("ci", function* () { yield* ${approve(title)}; yield* deploy })`],
  ] as const) for (const title of ["Ship it?", "No?"]) test(`an approval nobody exported is asked in a Container without the deploy's secret, and a no stops the deploy: ${name}, ${title}`, async () => {
    const project = mkdtempSync(join(tmpdir(), "effect-ci-approve-"));
    try {
      mkdirSync(join(project, ".git")); mkdirSync(join(project, ".agents"));
      writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
const deploy = CI.step("deploy", function* () { yield* CI.env("LP_TOKEN"); const source = yield* CI.Source; yield* (yield* source.checkout()).exec("echo shipped") })
${body(title)}
`);
      const { commands, failure, asked } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
      const where = `${name}, ${title}`, ran = commands.filter(({ command }) => command.includes("$r run"));
      assert.deepEqual(asked, [title], where);
      assert.equal(failure === undefined, title !== "No?", `${where}: ${failure}`);
      assert.deepEqual([...new Set(ran.filter(({ secrets }) => secrets.length).map(({ stepId }) => stepId))], title === "No?" ? [] : ["deploy"], where);
    } finally { rmSync(project, { recursive: true, force: true }); }
  });
}

// The plan runs no command: there `version` gives nothing, and the person would be asked to ship "undefined".
{
  const head = `import * as CI from "@effect-ci/ci"
const deploy = CI.step("deploy", function* () { SECRET; const source = yield* CI.Source; yield* (yield* source.checkout()).exec("echo shipped") })
const version = CI.step("version", function* () { const source = yield* CI.Source; const work = yield* (yield* source.checkout()).exec("printf 1.2.3 > VERSION"); return yield* work.readFile("VERSION") })
const tests = CI.step("tests", function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec("true") })
`;
  const flow = (body: string) => `export default CI.workflow("ci", function* () { ${body}; yield* deploy })\n`;
  const real = "Ship 1.2.3?", cases: Record<string, readonly [code: string, title: string, splits: boolean]> = {
    "a step's value": [flow("const v = yield* version; yield* CI.approval({ title: `Ship ${v}?` })"), real, false],
    "a choice by it": [flow('const v = yield* version; yield* CI.approval({ title: v ? "Ship 1.2.3?" : "Nothing new?" })'), real, false],
    "a stand-in": [flow('const v = yield* version.pipe(CI.whenPlanning(() => "0.0.0")); yield* CI.approval({ title: `Ship ${v}?` })'), real, false],
    "plain text": [flow('yield* tests; yield* CI.approval({ title: "Ship 1.2.3?" })'), real, true],
    "a second one": [flow('yield* tests; yield* CI.approval({ title: "Ship 1.2.3?" }); yield* CI.approval({ title: "Sure?" })'), `${real},Sure?`, true],
    // The plan has no version, so it would see a deploy nobody has to approve.
    "whether it's asked": [`const approve = CI.step("approve", function* () { yield* CI.approval({ title: "Ship 1.2.3?" }) })\n` + flow("const v = yield* version; if (v) yield* approve"), real, false],
    "whether it's asked, exported": [`export const approve = CI.step("approve", function* () { yield* CI.approval({ title: "Ship 1.2.3?" }) })\nexport { deploy, version }\n` + flow("const v = yield* version; if (v) yield* approve"), real, false],
    "a release step": [`const approve = CI.step("approve", function* () { yield* CI.approval({ title: "Ship 1.2.3?" }) })
const release = CI.step("release", function* () { const v = yield* version; if (v) yield* approve; yield* deploy })
export default CI.workflow("ci", function* () { yield* tests; yield* release })\n`, real, true],
    "its own step": ['const approve = CI.step("approve", function* () { const v = yield* version; yield* CI.approval({ title: `Ship ${v}?` }) })\n' + flow("yield* approve"), real, true],
  };
  for (const [name, [code, title, splits]] of Object.entries(cases)) for (const secret of [true, false]) test(`an approval is asked only with the text the run gives it: ${name}, ${secret ? "with" : "without"} a secret`, async () => {
    const project = mkdtempSync(join(tmpdir(), "effect-ci-text-"));
    try {
      mkdirSync(join(project, ".git")); mkdirSync(join(project, ".agents"));
      writeFileSync(join(project, ".agents/ci.ts"), head.replace("SECRET", secret ? 'yield* CI.env("LP_TOKEN")' : "") + code);
      const { commands, failure, asked } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
      const where = `${name}, ${secret ? "with" : "without"} a secret`, ran = commands.filter(({ command }) => command.includes("$r run"));
      assert.equal(failure, undefined, `${where}: ${failure}`);
      assert.equal(asked.join(), title, where);
      assert.equal(new Set(ran.map(({ stepId }) => stepId)).size > 1, splits, where);
    } finally { rmSync(project, { recursive: true, force: true }); }
  });
}

// `changed = …` in a step: only that step's Container sees it, so a plan can't know that the workflow then asks a person.
test("a workflow that decides by what a step set, not by what it returned, never ships without what it decides", async () => {
  const sets = {
    "a variable of the file": ["let changed = false", "changed = true", "changed"],
    "a Ref": ["const changed = Ref.makeUnsafe(false)", "yield* Ref.set(changed, true)", "yield* Ref.get(changed)"],
    "a list": ["const changed = []", 'changed.push("src")', "changed.length"],
    "two that only matter together": ["let changed = false, big = false", "changed = big = true", "changed && big"],
  };
  const cases = Object.entries(sets).flatMap(([name, [made, set, read]]) => ["approve", "test"].flatMap(next => [false, true].flatMap(secret => ["", ...(name === "a variable of the file" ? ["a `let` of the workflow"] : [])].map(inside => ({ name: inside || name, made: made!, set: set!, read: read!, next, secret, inside: inside !== "" })))));
  await Promise.all(cases.map(async ({ name, made, set, read, next, secret, inside }) => {
    const project = twoChecks(), where = `${name}, then ${next}, ${secret ? "with" : "without"} a secret`;
    const detect = `CI.step("detect", function* () { yield* run("echo detect")(); if ((yield* CI.executionMode) === "execute") { ${set} } })`;
    writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
import * as Ref from "effect/Ref"
const run = command => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
export const approve = CI.step("approve", function* () { yield* CI.approval({ title: "Ship?" }) })
export const test = CI.step("test", run("echo tested; exit 1"))
export const deploy = CI.step("deploy", function* () { ${secret ? 'yield* CI.env("LP_TOKEN"); ' : ""}yield* run("echo deployed")() })
${inside ? "" : `${made}\nexport const detect = ${detect}`}
export default CI.workflow("ci", function* () { ${inside ? `${made}; yield* ${detect}` : "yield* detect"}; if (${read}) yield* ${next}; yield* deploy })\n`);
    try {
      const { commands, failure, asked } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
      const ran = commands.filter(({ command }) => command.includes("$r run")), shipped = ran.some(({ command, stepId }) => /--step=.?deploy| run deploy/.test(command) || stepId === "deploy");
      assert.ok(!shipped, `${where}: deployed by itself`);
      if (next === "approve") { assert.equal(failure, undefined, `${where}: ${failure}`); assert.deepEqual(asked, ["Ship?"], where); }
      else assert.match(String(failure), /Command failed/, where);
    } finally { rmSync(project, { recursive: true, force: true }); }
  }));
});

// The shape most projects have. Before, looking for the other managers' lockfiles counted as a value the plan can't know.
test("tests, an approval and a deploy each run by themselves, whatever the project's package manager", async () => {
  const sh = (id: string, value?: string, secret = false) => CI.step(id, function* (): any { if (secret) yield* CI.env("TOKEN"); yield* (yield* CI.workspace).exec(id); return value; });
  const tests = sh("tests"), lint = sh("lint"), deploy = sh("deploy", undefined, true), site = sh("site", "https://site.example", true), ask = () => CI.approval({ title: "Ship?" });
  const changed = CI.step("changed", function* () { return yield* (yield* CI.workspace).readFile("changed.txt"); });
  const plan = async (body: () => Generator<any, void, any>, files: ReadonlyArray<string>, exported: Record<string, unknown> = {}) => {
    const project = mkdtempSync(join(tmpdir(), "effect-ci-shape-"));
    try {
      for (const file of files) writeFileSync(join(project, file), file === "package.json" ? "{}" : "");
      const planned = await planProgram({ default: CI.workflow("ci", body), ...exported }, [], project);
      return plannedChecks(planned)?.map(({ stepId, after }) => `${stepId}[${after}]`).join(" ") ?? "whole";
    } finally { rmSync(project, { recursive: true, force: true }); }
  };
  for (const files of [["package.json", "pnpm-lock.yaml"], ["package.json", "package-lock.json"], ["package.json"], []]) for (const exported of [{}, { tests, lint, deploy, site, changed }]) {
    const where = files.join();
    assert.equal(await plan(function* () { yield* tests; yield* ask(); yield* deploy; }, files, exported), "tests[] ci approval[tests] deploy[ci approval]", where);
    assert.equal(await plan(function* () { yield* CI.all([tests, lint]); yield* ask(); yield* site; }, files, exported), "tests[] lint[] ci approval[tests,lint] site[ci approval]", where);
    // The value comes last and decides nothing; or it decides whether there's more.
    assert.equal(await plan(function* () { yield* tests; if (yield* changed) yield* lint; }, files, exported), "whole", where);
    assert.equal(await plan(function* () { yield* tests; if ((yield* changed) === "code") yield* lint; }, files, exported), "whole", where);
    assert.equal(await plan(function* () { yield* tests; switch (yield* changed) { case "code": yield* lint; } }, files, exported), "whole", where);
    assert.equal(await plan(function* () { yield* deploy; if (yield* changed) yield* lint; }, files, exported), "whole", where);
  }
});

// A step runs when one use of it holds: all the gates around that use, and what uses it runs.
test("a plan's gates decide as `effect-ci run` does, and a step nothing runs gets no secret", async () => {
  const main = CI.Condition.ref("refs/heads/main"), push = CI.Condition.event("Push"), queue = CI.Condition.event("MergeQueue");
  const deploy = CI.step("deploy", function* () { yield* CI.secret("TOKEN"); });
  const needing = (id: string, use: Effect.Effect<unknown, unknown, any>) => CI.step(id, function* () { yield* use; });
  const smoke = needing("smoke", deploy), gatedInside = needing("smoke", deploy.pipe(CI.when(main)));
  const deploys: ReadonlyArray<readonly [name: string, body: () => Generator<any, any, any>, onMain: boolean, onFeature: boolean, inQueue: boolean]> = [
    ["two gates", function* () { yield* deploy.pipe(CI.when(main), CI.when(push)); }, true, false, false],
    ["the other order", function* () { yield* deploy.pipe(CI.when(push), CI.when(main)); }, true, false, false],
    ["used with and without a gate", function* () { yield* deploy; yield* deploy.pipe(CI.when(main)); }, true, true, true],
    ["used with two gates", function* () { yield* deploy.pipe(CI.when(main)); yield* deploy.pipe(CI.when(queue)); }, true, false, true],
    ["what needs it is gated", function* () { yield* smoke.pipe(CI.when(main)); }, true, false, false],
    ["both are gated", function* () { yield* deploy.pipe(CI.when(main)); yield* smoke.pipe(CI.when(main)); }, true, false, false],
    ["what needs it isn't gated", function* () { yield* deploy.pipe(CI.when(main)); yield* smoke; }, true, true, true],
    ["gated inside what uses it", function* () { yield* gatedInside; }, true, false, false],
  ];
  for (const [name, body, ...expected] of deploys) for (const [index, [event, ref]] of ([["push", "refs/heads/main"], ["push", "refs/heads/feature"], ["merge_group", "refs/effect-ci/queue/main/abc"]] as const).entries()) {
    const at = CIInternal.eventFromName(event, { provider: "cloudflare", ref }), where = `${name}, ${event} ${ref}`;
    let ran = false;
    const { plan } = await Effect.runPromise(CI.run(CI.workflow("ci", body), { mode: "plan", output: "silent", event: at }));
    await Effect.runPromise(CI.run(CI.workflow("ci", body), { output: "silent", event: at,
      secrets: { resolve: () => Effect.sync(() => { ran = true; return Redacted.make("canary"); }) } }));
    assert.equal(ran, expected[index], `in one process: ${where}`);
    const checks = await checksOf(body, {}, [event, ref]) ?? [];
    assert.equal(checks.some(check => check.secrets.includes("TOKEN")), expected[index], `on a host: ${where}`);
    assert.equal(planSecrets({ plan: { plan } }, at).includes("TOKEN"), expected[index], `its secrets: ${where}`);
    assert.ok(!expected[index] || !skippedSteps({ plan: { plan } }, at).some(line => line.startsWith("deploy")), `it says skipped: ${where}`);
  }
});

/** A run whose sandbox answers `sandbox`: the commands it ran, and what each step returned. */
const runSandboxed = async (sandbox: Awaited<ReturnType<NonNullable<StandaloneOptions["planInIsolate"]>>>) => {
  const project = twoChecks();
  try { return await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, planInIsolate: async () => sandbox })); }
  finally { rmSync(project, { recursive: true, force: true }); }
};

test("a workflow that makes its steps while it runs, runs whole from its sandbox plan: no Container plans it", async () => {
  const node = { id: "build", inline: true, after: [], dependencies: [], secrets: ["TOKEN"] };
  const { commands, failure } = await runSandboxed({ planned: { plan: { plan: { nodes: [node], next: { asked: ["build"], passes: true, checks: [{ id: "build", after: [], runs: ["build"] }] } } } }, reads: [], dirs: [], goals: [] });
  assert.equal(failure, undefined, String(failure));
  assert.ok(!planCommands(commands).includes("plan"), "the workflow only runs");
  assert.equal(commands.filter(({ command }) => command.includes("$r run")).length, 1);
});

// Nobody is asked to write it otherwise. Whole, each command still gets only what its own step declares.
test("a workflow a host can't split runs whole, and only the step that declares a secret gets it", async () => {
  const ci = (tests: string, secret: string) => `import * as CI from "@effect-ci/ci"
const sh = (command: string) => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
const deploy = CI.step("deploy", function* () { ${secret}yield* sh('test ${secret ? "-n" : "-z"} "$LP_TOKEN"')() })
export default CI.workflow("ci", function* () { ${tests}; yield* deploy })
`;
  const inside = `yield* CI.step("unit tests", sh('test -z "$LP_TOKEN$EFFECT_CI_ENV"'))`, token = `yield* CI.env("LP_TOKEN"); `;
  for (const sandbox of [false, true]) for (const [name, code, secrets] of [["with a secret", ci(inside, token), ["LP_TOKEN"]], ["without one", ci(inside, ""), []]] as const) {
    const project = mkdtempSync(join(tmpdir(), "effect-ci-shared-")), module = new URL(`./.shared-${process.pid}-${randomUUID()}.ts`, import.meta.url), cwd = process.cwd();
    try {
      mkdirSync(join(project, ".git")); mkdirSync(join(project, ".agents")); writeFileSync(join(project, ".agents/ci.ts"), code); writeFileSync(module, code);
      const loaded = await import(module.href), where = `${name}, ${sandbox ? "sandbox" : "Container"}`;
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20,
        ...(sandbox ? { planInIsolate: async () => ({ planned: JSON.parse(JSON.stringify(await planProgram(loaded, [], project))), reads: [], dirs: [], goals: [] }) } : {}) }));
      assert.equal(commands.filter(({ command }) => command.includes("$r run")).length, 1, where);
      assert.deepEqual(commands.flatMap(({ secrets }) => secrets), secrets, where);
      assert.equal(failure, undefined, `${where}: ${failure}`);
    } finally { process.chdir(cwd); rmSync(module, { force: true }); rmSync(project, { recursive: true, force: true }); }
  }
  // A command of the workflow's own runs in what an earlier step left, so it isn't a check by itself.
  const build = CI.step("build", function* () { return yield* (yield* CI.workspace).exec("build"); });
  assert.equal(plannedChecks(await planProgram({ default: CI.workflow("ci", function* () { yield* (yield* build).exec("npm test"); }) }, [], tmpdir())), undefined);
  const planned = async (body: () => Generator<any, any, any>, ref = "refs/heads/feature") => {
    const at = CIInternal.eventFromName("push", { provider: "cloudflare", ref });
    const plan = JSON.parse(JSON.stringify(await planProgram({ default: CI.workflow("ci", body) }, [], tmpdir(), { name: "push", ref })));
    return { checks: plannedChecks(plan, at)?.length, secrets: planSecrets(plan, at) };
  };
  const shipping = function* () { yield* CI.env("LP_TOKEN"); };
  // Nothing runs on this event: no step, so no secret either.
  const deploy = CI.step("deploy", shipping).pipe(CI.when(CI.Condition.ref("refs/heads/main")));
  assert.deepEqual(await planned(function* () { yield* deploy; }), { checks: undefined, secrets: [] });
  // One step that runs the rest gets what it would as a check of its own.
  assert.deepEqual(await planned(function* () { yield* CI.step("ship", function* () { yield* build; yield* shipping(); }); }), { checks: undefined, secrets: ["LP_TOKEN"] });
  // A plan the host can't read, as from an older planner, runs nothing with a secret.
  for (const secrets of [["TOKEN"], []]) assert.match(unreadablePlan({ plan: { plan: { nodes: [{ id: "deploy", secrets }] } } })!.message, /can't read the workflow's plan/);
});

// The most ordinary deploy there is. The host can't know the URL ahead, so the whole workflow runs in one Container.
// After a yes, the steps that passed before it keep what they returned.
{
  for (const secret of [true, false]) for (const [name, body, ships] of [
    ["deploy, then smoke test", "const url = yield* deploy; yield* smokeTest(url)", ["shipped", "smoked https://1.site.example"]],
    ["after tests and an approval", 'yield* tests; yield* CI.approval({ title: "Ship?" }); const url = yield* deploy; yield* smokeTest(url)', ["tested", "asked", "shipped", "smoked https://1.site.example"]],
    ["the approval in a step", "yield* tests; yield* approve; const url = yield* deploy; yield* smokeTest(url)", ["tested", "asked", "shipped", "smoked https://1.site.example"]],
    ["asked after the deploy", 'const url = yield* deploy; yield* CI.approval({ title: "Keep it?" }); yield* smokeTest(url)', ["shipped", "asked", "smoked https://1.site.example"]],
    ["asked with its URL", 'const url = yield* deploy; yield* CI.approval({ title: `Keep ${url}?` }); yield* smokeTest(url)', ["shipped", "asked", "smoked https://1.site.example"]],
    ["asked twice", 'const url = yield* deploy; yield* approve; yield* smokeTest(url); yield* CI.approval({ title: `Keep ${url}?` })', ["shipped", "asked", "smoked https://1.site.example", "asked"]],
    ["one that can be rolled back", 'const url = yield* deploy.pipe(CI.rollback(CI.step("undo", function* () { yield* run("echo undone >> LOG") }))); yield* approve; yield* smokeTest(url)', ["shipped", "asked", "smoked https://1.site.example"]],
    ["refused after the deploy", 'const url = yield* deploy.pipe(undo); yield* CI.approval({ title: "No?" }); yield* smokeTest(url)', ["shipped", "asked", "undone to v1"]],
    ["refused inside a step", 'yield* CI.step("release", function* () { yield* deploy.pipe(undo); yield* CI.approval({ title: "No?" }) })', ["shipped", "asked", "undone to v1"]],
    ["refused the second time", 'const url = yield* deploy.pipe(undo); yield* approve; yield* smokeTest(url); yield* CI.approval({ title: "No?" })', ["shipped", "asked", "smoked https://1.site.example", "asked", "undone to v1"]],
    ["refused, and one rollback fails", 'yield* live; yield* deploy.pipe(undo); yield* tests.pipe(CI.rollback(broken)); yield* CI.approval({ title: "No?" })', ["shipped", "tested", "asked", "broken", "undone to v1"]],
    ["refused", 'yield* CI.approval({ title: "No?" }); const url = yield* deploy; yield* smokeTest(url)', ["asked"]],
  ] as const) test(`a smoke test gets the URL its deploy returned, and nothing ships before the approval: ${name}, ${secret ? "with" : "without"} a secret`, async () => {
    const project = twoChecks(), log = join(project, "..", `effect-ci-ships-${randomUUID()}`), where = `${name}, ${secret ? "with" : "without"} a secret`;
    writeFileSync(log, "");
    // A stand-in for the deploy: each one that really runs gives another URL.
    writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
const run = (command: string) => Effect.gen(function* () { const source = yield* CI.Source; return yield* (yield* source.checkout()).exec(command) })
import * as Effect from "effect/Effect"
const tests = CI.step("tests", function* () { yield* run(\`test -z "$LP_TOKEN" && echo tested >> ${log}\`) })
const approve = CI.step("approve", function* () { yield* CI.approval({ title: "Ship?" }) })
const deploy = CI.step("deploy", function* () {
  ${secret ? 'yield* CI.env("LP_TOKEN")' : ""}
  const work = yield* run(\`${secret ? 'test -n "$LP_TOKEN" && ' : ""}echo shipped >> ${log} && printf "https://$(grep -c shipped ${log}).site.example" > URL\`)
  return yield* work.readFile("URL")
})
const live = CI.step("live", function* () { return "v1" })
const undo = CI.rollback(CI.step("undo", function* () { const version = yield* live; yield* run(\`echo undone to \${version} >> ${log}\`) }))
const broken = CI.step("broken", function* () { yield* run("echo broken >> ${log}; exit 1") })
const smokeTest = (url: string) => CI.step("smoke test", function* () { yield* run(\`test -z "$LP_TOKEN" && echo "smoked \${url}" >> ${log}\`) })
export default CI.workflow("ci", function* () { ${body.replace("LOG", log)} })\n`);
    try {
      const { failure, commands } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }), undefined, undefined, undefined, {}, undefined, undefined, title => appendFileSync(log, "asked\n"));
      if (name.startsWith("refused")) assert.ok(failure, where); else assert.equal(failure, undefined, `${where}: ${failure}`);
      assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ships, where);
      assert.equal(new Set(commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId)).size, 1, where);
    } finally { rmSync(project, { recursive: true, force: true }); rmSync(log, { force: true }); }
  });
}

// Waiting for an answer is no failure: code that goes on after a failure (tell someone, try again) must not see it.
{
  const yes = "Ship?", no = "No?", released = ["shipped", "asked", "released", "smoked"];
  for (const [name, body, title, logged] of [
    ["the release is caught", "yield* release.pipe(Effect.catch(() => notify))", yes, released],
    ["its cause is caught", "yield* release.pipe(Effect.catchCause(() => notify))", yes, released],
    ["only the approval is caught", "yield* approve.pipe(Effect.catch(() => notify)); yield* release", yes, released],
    ["an approval of the workflow's own is caught", "yield* CI.approval({ title: TITLE }).pipe(Effect.catch(() => notify)); yield* release", yes, ["shipped", "asked", "asked", "released", "smoked"]],
    ["caught inside a step", 'yield* CI.step("all", function* () { yield* release.pipe(Effect.catch(() => notify)) })', yes, released],
    ["looked at as a result", "const end = yield* Effect.exit(release); if (Exit.isFailure(end)) yield* notify", yes, released],
    ["a step with retries", 'yield* CI.step("again", function* () { yield* release }, { retries: { limit: 2, delay: 0 } })', yes, released],
    // Both are in this one folder: the release keeps its turn while it waits, so nothing changes the files it ships.
    ["beside another step", "yield* CI.all([release, slow]).pipe(Effect.catch(() => notify))", yes, ["shipped", "asked", "released", "slow", "slow too", "smoked"]],
    ["given up on", 'yield* release.pipe(Effect.raceFirst(gaveUp), Effect.catch(() => notify))', yes, released],
    // A step's own command doesn't wait for a turn. It runs again with the step, after the answer.
    ["given up on, beside a command", 'yield* CI.step("all", function* () { yield* CI.all([release.pipe(Effect.raceFirst(gaveUp), Effect.catch(() => notify)), untilThen]) })', yes, ["shipped", "slow", "asked", "released", "smoked"]],
    // Cleanup runs when the run stops to wait, and again at its end (packages/ci/APPROVAL.md).
    ["with cleanup", "yield* release.pipe(Effect.ensuring(Effect.ignore(cleanup)))", yes, ["shipped", "cleaned", "asked", "released", "cleaned", "smoked"]],
    ["a no ends the run", "yield* release.pipe(Effect.catch(() => notify))", no, ["shipped", "asked"]],
    ["a no, and nothing caught", "yield* release", no, ["shipped", "asked"]],
  ] as const) test(`a run that waits for an approval asks it, whatever the workflow does with a failure: ${name}`, async () => {
    const project = twoChecks(), log = join(project, "..", `effect-ci-waits-${randomUUID()}`);
    writeFileSync(log, "");
    // What the deploy returned goes to the smoke test, so the workflow runs whole.
    writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Deferred from "effect/Deferred"
import { readFileSync, writeFileSync } from "node:fs"
const run = (command: string) => Effect.gen(function* () { const source = yield* CI.Source; return yield* (yield* source.checkout()).exec(command) })
const step = (id: string, text: string) => CI.step(id, function* () { yield* run("echo " + text + " >> ${log}") })
const notify = step("notify", "notified"), cleanup = CI.always(step("cleanup", "cleaned"))
const tooSlow = step("too slow", "slow too")
const slow = CI.step("slow", function* () { yield* run("sleep 1; echo slow >> ${log}"); yield* tooSlow })
const untilThen = run("grep -q slow ${log} || { until [ -e ${log}.gave-up ]; do sleep 0.1; done; echo slow >> ${log}; }")
const asking = Deferred.makeUnsafe<void>()
const approve = CI.step("approve", function* () { yield* Deferred.succeed(asking, undefined); yield* CI.approval({ title: "${title}" }) })
// What Effect.timeout does, but counted from the question, and only before the answer: the release takes as long as it needs.
const gaveUp = Effect.gen(function* () {
  yield* Deferred.await(asking)
  if ((yield* CI.executionMode) === "plan" || readFileSync("${log}", "utf8").includes("asked")) return yield* Effect.never
  yield* Effect.sleep("500 millis")
  writeFileSync("${log}.gave-up", "")
  return yield* Effect.fail(new Error("gave up"))
})
const release = CI.step("release", function* () { yield* approve; yield* run("echo released >> ${log}") })
const deploy = CI.step("deploy", function* () { const work = yield* run("echo shipped >> ${log} && printf https://site.example > URL"); return yield* work.readFile("URL") })
const smokeTest = (url: string | undefined) => CI.step("smoke test", function* () { yield* run("test " + url + " = https://site.example && echo smoked >> ${log}") })
export default CI.workflow("ci", function* () { const url = yield* deploy; ${body.replace("TITLE", JSON.stringify(title))}; yield* smokeTest(url) })\n`);
    try {
      const { failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }), undefined, undefined, undefined, {}, undefined, undefined, () => appendFileSync(log, "asked\n"));
      assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), logged, name);
      assert.equal(failure === undefined, title === yes, `${name}: ${failure}`);
    } finally { rmSync(project, { recursive: true, force: true }); for (const file of [log, `${log}.gave-up`]) rmSync(file, { force: true }); }
  });
}

test("a plan the sandbox refuses is made in a Container, and the push output says why", async () => {
  const { commands, failure, outputs } = await runSandboxed({ refused: ".agents/ci.ts imports zod, which the sandbox doesn't have" });
  assert.equal(failure, undefined, String(failure));
  assert.ok(planCommands(commands).includes("plan"));
  assert.deepEqual(eventLines({ type: "step_completed", output: { kind: "value", data: outputs["project workflow"] } }),
    ["planned in a Container, not the sandbox: .agents/ci.ts imports zod, which the sandbox doesn't have"]);
});

test("a sandbox plan that needs a CI.image ends the run before any Container starts, so the host starts the run again in it", async () => {
  const message = `CI_IMAGE_REQUIRED: this workflow runs in the host's "image-da9a5838c418" image (.agents/ci/deploy-host.Dockerfile), not "default"`;
  const { commands, failure } = await runSandboxed({ planned: { plan: { plan: { nodes: [] }, error: { message } } }, reads: [], dirs: [], goals: [] });
  assert.match(String(failure), /CI_IMAGE_REQUIRED/);
  assert.deepEqual(commands, []);
});

// The run's own Container only checked the commit out, and each check does that itself: 4-8 s of
// every push, and ~60 s on the first one after a deploy (OVERHEAD).
test("a normal push starts no Container before its checks; a plan that needs one frees it before they start", async () => {
  const project = twoChecks();
  try {
    const { planProgram } = await import("./plan-runtime.ts");
    const planned = await planProgram(await import("../../../examples/supersede-by-inputs/.agents/ci.ts"), [], project);
    const run = async (sandbox: boolean) => {
      const freed: number[] = [];
      const result = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, {
        containers: 20, ...(sandbox ? { planInIsolate: async () => ({ planned, reads: [".agents/ci.ts"], dirs: [], goals: [] }) } : {}),
        checkout: CI.Workspace.local(project), releasePlan: async () => { freed.push(Date.now()); } }));
      assert.equal(result.failure, undefined, String(result.failure));
      assert.deepEqual(result.commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId).sort(), ["check-a", "check-b"]);
      return { ...result, freed };
    };
    const normal = await run(true);
    assert.deepEqual([normal.runCheckouts, normal.freed.length], [0, 0]);
    const fallback = await run(false);
    assert.deepEqual([fallback.runCheckouts, fallback.freed.length], [1, 1]);
    assert.ok(fallback.commands.filter(({ stepId }) => stepId !== "project workflow").every(({ started }) => started >= fallback.freed[0]!));
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("the host orders what a workflow asks for however its code waits: forks, pauses, promises and finalizers", async () => {
  const step = (id: string): any => CI.step(id, running(id)), test = step("test"), lint = step("lint"), deploy = step("deploy"), cleanup = step("cleanup"), rollback = step("rollback");
  const both: any = CI.step("both", function* (): any { yield* CI.all([lint, cleanup]); }), steps = { test, lint, deploy, cleanup, rollback, both }, promise = (ms: number) => Effect.promise(() => new Promise<void>(done => setTimeout(done, ms)));
  const planned = async (body: () => Generator<any, any, any>, failed: ReadonlyArray<CIInternal.FailedCheck> = []) => {
    const plan = splitPlan(JSON.parse(JSON.stringify(await planProgram({ default: CI.workflow("ci", body), ...steps }, [], process.cwd(), undefined, failed))));
    return plan && "checks" in plan ? `${plan.checks.map(({ stepId, after }) => `${stepId}[${after}]`).join(" ")}${plan.passes ? "" : " fails"}` : "whole";
  };
  const failed = [{ id: "test", own: true }];
  assert.equal(await planned(function* () { const fork = yield* Effect.forkChild(test); yield* lint; yield* Fiber.join(fork as any); yield* deploy; }), "lint[] test[] deploy[lint,test]");
  for (const pause of [Effect.sleep("200 millis"), promise(200)]) {
    assert.equal(await planned(function* () { yield* test; yield* pause; yield* deploy; }), "test[] deploy[test]");
    assert.equal(await planned(function* () { yield* pause; yield* test; yield* deploy; }), "test[] deploy[test]");
  }
  await assert.rejects(planned(function* () { yield* test.pipe(Effect.timeout("10 minutes")); yield* deploy; }), /stops waiting for step test after a time/);
  // A pause in what only runs after a failure, and a step whose body waits for several.
  assert.equal(await planned(function* () { yield* test.pipe(Effect.catch(() => Effect.andThen(Effect.sleep("1 minute"), cleanup))); yield* deploy; }, failed), "cleanup[] deploy[cleanup]");
  assert.equal(await planned(function* () { yield* test.pipe(Effect.catch(() => both)); yield* deploy; }, failed), "both[] deploy[both]");
  const ensured = function* () { yield* test.pipe(Effect.ensuring(Effect.ignore(cleanup))); yield* deploy; };
  assert.equal(await planned(ensured), "test[] cleanup[test] deploy[cleanup]");
  assert.equal(await planned(ensured, failed), "cleanup[] fails");
  // A finalizer that does several things at once waits for its own.
  for (const several of [CI.all([cleanup, rollback]), Effect.flatMap(Effect.forkChild(CI.all([cleanup, rollback])), fork => Fiber.join(fork as any))] as ReadonlyArray<any>)
    assert.equal(await planned(function* () { yield* test.pipe(Effect.ensuring(Effect.ignore(several))); yield* deploy; }), "test[] cleanup[test] rollback[test] deploy[cleanup,rollback]");
  // A time limit there counts no more than elsewhere.
  await assert.rejects(planned(function* () { yield* test.pipe(Effect.ensuring(Effect.ignore(Effect.timeout(CI.all([cleanup, rollback]), "1 minute")))); yield* deploy; }), /stops waiting for step (cleanup|rollback) after a time/);
  assert.equal(await planned(function* () { yield* test; yield* deploy.pipe(Effect.onError(() => Effect.ignore(rollback))); }), "test[] deploy[test]");
  assert.equal(await planned(function* () { yield* test.pipe(Effect.onExit(exit => Effect.ignore(Exit.isSuccess(exit) ? deploy : rollback))); }), "test[] deploy[test]");
  assert.equal(await planned(function* () { yield* Effect.acquireUseRelease(lint, () => test, () => Effect.ignore(cleanup)); yield* deploy; }), "lint[] test[lint] cleanup[test] deploy[cleanup]");
});

test("a step whose code started something beside a needed step never replaces that step's own check", async () => {
  const test = CI.step("test", running("test")), deploy = CI.step("deploy", running("deploy")), promise = Effect.promise(async () => {});
  const order = async (body: () => Generator<any, any, any>) => {
    const ship = CI.step("ship", body);
    return (await checksOf(function* () { yield* test; yield* ship; }, { test, deploy, ship }))!.map(({ stepId, after }) => `${stepId}[${after}]`).join(" ");
  };
  assert.equal(await order(function* () { yield* test; yield* deploy; }), "ship[]");
  for (const body of [
    function* (): any { const fork = yield* Effect.forkChild(deploy); yield* test; yield* Fiber.join(fork as any); },
    function* (): any { const fork = yield* Effect.forkDetach(deploy); yield* test; yield* Fiber.join(fork as any); },
    function* (): any { const fork = yield* Effect.forkScoped(deploy); yield* test; yield* Fiber.join(fork as any); },
    function* (): any { const fork = yield* Effect.forkChild(Effect.promise(async () => {})); yield* CI.all([test]); yield* Fiber.join(fork as any); },
    function* (): any { yield* promise; yield* test; },
    function* (): any { yield* CI.all([deploy, test]); },
    function* (): any { yield* Effect.raceFirst(deploy, test); },
  ]) assert.equal(await order(() => (Effect.scoped(Effect.gen(body)) as any)[Symbol.iterator]()), "test[] ship[test]", body.toString());
});

test("planning ends, whatever the code does after a failure", { timeout: 60_000 }, async () => {
  const test = CI.step("test", running("test")), deploy = CI.step("deploy", running("deploy")), started = Date.now();
  await assert.rejects(checksOf(function* () { yield* Effect.retry(test as any, { while: () => true }); yield* deploy; }, { test, deploy }), /Step test runs once/);
  assert.ok(Date.now() - started < 30_000);
});

test("steps kept at the top of ci.ts for after a failure are never lost", async () => {
  const step = (id: string): any => CI.step(id, running(id)), test = step("test"), lint = step("lint"), deploy = step("deploy"), strict = step("strict");
  for (const catches of [[lint], [lint, test]]) for (const failed of [[], [{ id: "lint", own: true }], [{ id: "test", own: true }, { id: "lint", own: true }]]) {
    const once: any = Effect.runSync(Effect.cached(CI.all([strict]) as any));
    const body = function* (): any { for (const each of catches) yield* each.pipe(Effect.catch(() => once)); if (catches.length === 1) yield* CI.optional(test); yield* deploy; };
    const plan = splitPlan(JSON.parse(JSON.stringify(await planProgram({ default: CI.workflow("ci", body), test, lint, deploy, strict }, [], process.cwd(), undefined, failed))));
    assert.ok(plan && "varies" in plan && plan.varies, JSON.stringify(plan));
  }
});

test("a workflow that asks for less the second time never deploys without its tests", async () => {
  const top = (kept: string) => `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
const run = (command) => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
export const test = CI.step("test", run("exit 1"))
export const deploy = CI.step("deploy", function* () { SECRET yield* run("echo deployed")() })
${kept}`;
  for (const kept of [
    "const once = Effect.runSync(Effect.cached(CI.all([test])))\nexport default CI.workflow('ci', function* () { yield* once; yield* deploy })",
    "let done = false\nexport default CI.workflow('ci', function* () { if (!done) { done = true; yield* test }; yield* deploy })",
  ]) for (const secret of ["", 'yield* CI.secret("CLOUDFLARE_API_TOKEN");']) {
    const project = twoChecks();
    writeFileSync(join(project, ".agents/ci.ts"), top(kept).replace("SECRET", secret));
    try {
      const { commands, failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }));
      assert.match(String(failure), /Command failed \(1\)/);
      assert.doesNotMatch((failure as CI.CommandError).output?.stdout ?? "", /^.*\bdeployed$/m);
      assert.ok(commands.every(({ stepId, command }) => stepId === "project workflow" && !command.includes("$r run deploy")), "nothing ran by itself");
    } finally { rmSync(project, { recursive: true, force: true }); }
  }
});

{
  const cancelled = "effect-ci: superseded by 0a1b2c3: 'a/input.txt' changed, cancelled; the run for 0a1b2c3 reruns it\n";
  const top = (body: string) => `import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
const run = (command) => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
export const test = CI.step("test", run("exit 2"))
export const lint = CI.step("lint", run("exit 3"))
export const crash = CI.step("crash", function* () { yield* run("true")(); if ((yield* CI.executionMode) === "execute") throw new TypeError("crashed") })
const exits = (code) => CI.step(\`exits-\${code}\`, function* () { yield* run("true")(); if ((yield* CI.executionMode) === "execute") process.exit(code) })
export const exits5 = exits(5), exits7 = exits(7)
export const badHandler = CI.step("bad-handler", function* () { yield* run("true")(); if ((yield* CI.executionMode) === "execute") { process.on("uncaughtException", () => { throw new Error("handler") }); setTimeout(() => { throw new Error("late") }, 0); yield* Effect.sleep("5 seconds") } })
export const needsCrash = CI.step("needs-crash", function* () { yield* crash })
export const needsTest = CI.step("needs-test", function* () { yield* test })
export const notify = CI.step("notify", run("echo notified"))
export const deploy = CI.step("deploy", run("echo deployed"))
export const approve = CI.step("approve", function* () { yield* CI.approval({ title: "Ship though the test failed?" }) })
export default CI.workflow("ci", function* () { ${body} })\n`;
  for (const [body, exit, asks, ran] of [
    ["yield* test.pipe(Effect.catch(e => e.exitCode === 2 ? approve : Effect.void)); yield* deploy", 0, 0, "test"],
    ["yield* test.pipe(Effect.catch(e => e instanceof CI.CommandError ? approve : Effect.void)); yield* deploy", 0, 0, "test"],
    ["yield* test.pipe(Effect.catchTag('CommandError', () => approve)); yield* deploy", 0, 0, "test"],
    ["const e = yield* Effect.exit(test); if (Exit.isFailure(e) && String(e.cause).includes('exit 2')) yield* approve; yield* deploy", 0, 0, "test"],
    ["yield* CI.all([test, notify]).pipe(Effect.catch(e => e.message.includes('2') ? approve : Effect.void)); yield* deploy", 0, 0, "notify test"],
    // Only that it failed is known.
    ["yield* test.pipe(Effect.catch(() => approve)); yield* deploy", 0, 1, "approve deploy test"],
    ["const e = yield* Effect.exit(test); if (Exit.isFailure(e)) yield* approve; yield* deploy", 0, 1, "approve deploy test"],
    // A crash isn't a failure the code goes on from, whoever crashed: one process stops too.
    ["yield* crash.pipe(Effect.catch(() => Effect.void)); yield* deploy", 0, 0, "crash"],
    ["yield* CI.optional(crash); yield* deploy", 0, 0, "crash"],
    ["yield* needsCrash.pipe(Effect.catch(() => Effect.void)); yield* deploy", 0, 0, "needs-crash"],
    ["const e = yield* Effect.exit(crash); if (Exit.isFailure(e) && Cause.hasDies(e.cause)) yield* approve; yield* deploy", 0, 0, "crash"],
    // Node.js's own exit codes: 7 is an `uncaughtException` handler that throws.
    ["yield* exits5.pipe(Effect.catch(() => notify)); yield* deploy", 0, 0, "exits-5"],
    ["yield* exits7.pipe(Effect.catch(() => notify)); yield* deploy", 0, 0, "exits-7"],
    ["yield* badHandler.pipe(Effect.catch(() => notify)); yield* deploy", 0, 0, "bad-handler"],
    // Nor once another check failed as code can go on from.
    ["yield* CI.all([CI.optional(crash), test.pipe(Effect.catch(() => Effect.void))]); yield* deploy", 0, 0, "crash test"],
    ["yield* needsTest.pipe(Effect.catch(() => approve)); yield* deploy", 0, 1, "approve deploy needs-test"],
    // It never ended, so it didn't fail.
    ["yield* CI.all([CI.optional(lint), CI.optional(test)]); yield* deploy", 130, 0, "lint test"],
    ["yield* test.pipe(Effect.catch(() => notify))", 130, 0, "test"],
    ["yield* CI.optional(test); yield* deploy", 130, 0, "test"],
  ] as const) test(`what comes after a failure: never decided by why it failed, nor by a cancelled check: ${body}${exit ? ", cancelled" : ""}`, async () => {
    const project = twoChecks(), ends: string[] = [];
    writeFileSync(join(project, ".agents/ci.ts"), top(body));
    try {
      const { commands, failure, asked } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, ended: ({ check, result }) => { ends.push(`${check} ${result}`); } }),
        stepId => stepId === "test" && exit ? exit : undefined, undefined, () => cancelled);
      assert.equal([...new Set(commands.filter(({ command }) => command.includes("$r run")).map(({ stepId }) => stepId))].sort().join(" "), ran, body);
      assert.equal(asked.length, asks, body);
      assert.equal(failure === undefined, asks === 1, `${body}: ${failure}`);
      if (exit) assert.ok(ends.includes("test cancelled"), ends.join());
    } finally { rmSync(project, { recursive: true, force: true }); }
  });
}

test("a run that goes on after the host was updated doesn't use the older version's plan", async () => {
  const project = twoChecks(), program = () => standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 });
  try {
    const { attempt, failure } = await runHost(project, program());
    assert.equal(failure, undefined);
    const again = (keep: (plan: any) => unknown) => runHost(project, program(), undefined, undefined, undefined, undefined, undefined,
      { previous: { ...attempt!, outputs: { ...attempt!.outputs, "project workflow": keep(attempt!.outputs["project workflow"]) } }, steps: ["check-a"] });
    assert.equal((await again(plan => plan)).failure, undefined);
    const { commands, failure: old } = await again(({ asked: _, passes: __, ...plan }) => plan);
    assert.match(String(old), /updated while this run was going.*push again/);
    assert.deepEqual(commands, []);
  } finally { rmSync(project, { recursive: true, force: true }); }
  // And one that arrives without what comes next, from another version's planner.
  const { commands, failure } = await runSandboxed({ planned: { plan: { plan: { nodes: [{ id: "deploy", target: "deploy" }] } } }, reads: [], dirs: [], goals: [] });
  assert.match(String(failure), /can't read the workflow's plan/);
  assert.deepEqual(commands, []);
});
test("a deploy after a question ships its own build, or the run fails: who wrote which file is kept while it waits", async () => {
  for (const [name, body, right] of [
    ["both built, then a question in the deploy", "yield* CI.all([A, B]); yield* deploy(A, true)", ["ran-app", "ran-web", "asked"]],
    ["the question in the release", "yield* CI.all([A, B]); yield* CI.approval({ title: 'Ship?' }); yield* deploy(A, false)", ["ran-app", "ran-web", "asked"]],
    ["the last build is the one it ships", "yield* CI.all([A, B]); yield* deploy(B, true)", ["ran-app", "ran-web", "asked", "ship:", "web"]],
    ["the record is gone", "yield* A; yield* deploy(A, true)", ["ran-app", "asked"], true],
  ] as const) {
    const project = twoChecks(), log = join(project, "..", `effect-ci-question-${randomUUID()}`);
    writeFileSync(log, "");
    writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
const build = (n: string) => CI.step("build-" + n, function* () { const w = yield* CI.workspace; return yield* w.exec("mkdir -p dist; echo " + n + " > dist/index.html; echo ran-" + n + " >> LOG") })
const A = build("app"), B = build("web")
const deploy = (of: any, asks: boolean) => CI.step("deploy", function* () { const w: any = yield* of; if (asks) yield* CI.approval({ title: "Ship?" }); yield* w.exec("echo ship: >> LOG; cat dist/index.html >> LOG") })
export default CI.workflow("ci", function* () { yield* CI.step("release", function* () { ${body} }) })\n`.replaceAll("LOG", log));
    try {
      const { failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }), undefined, undefined, undefined, {}, undefined, undefined, () => {
        appendFileSync(log, "asked\n");
        if (name !== "the record is gone") return;
        const kept = join(project, ".effect-ci/cache/passed-steps.json"), { files: _, ...rest } = JSON.parse(readFileSync(kept, "utf8"));
        writeFileSync(kept, JSON.stringify(rest));
      });
      assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), right, `${name}: ${String(failure)}`);
      assert.equal(failure === undefined, right.at(-1) !== "asked", name);
    } finally { rmSync(project, { recursive: true, force: true }); rmSync(log, { force: true }); }
  }
});
