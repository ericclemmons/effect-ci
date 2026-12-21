import assert from "node:assert/strict";
import test from "node:test";
import { hostProfile, instanceTypes } from "../host-profile.ts";
import { buildContext, setupProject, workflowImages } from "../workflow-images.ts";
import { requiredImage } from "./host-images.ts";
import { eventLines } from "./git-endpoint.ts";
import { checkRunMarker, imageRequired, localIsolatePeers, overcommitPath, startOvercommit, plannedChecks, selfHostContainerOptions, standaloneContainerOptions, standaloneProgram, type StandaloneOptions } from "./standalone-program.ts";
import { launchEnvironment } from "../../../packages/cloudflare/src/check-launch.ts";
import { cacheIdentity } from "../../../packages/cloudflare/src/cache-identity.ts";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cpSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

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
    maxRuns: 20, runContainers: 20, maxContainers: 20, deployRefs: "refs/heads/main",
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
      dockerfile: "./ci.Dockerfile", instance: "standard-3", maxRuns: 5, runContainers: 8, maxContainers: 20, deployRefs: "refs/heads/main" },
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
}).trim().split("\n").at(-1)!) as { tokens: ReadonlyArray<string>; tokenEnv: ReadonlyArray<string> };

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
  for (const tool of ["git", "pnpm", "vp", "mise"]) assert.match(options.setupCommand, new RegExp(`command -v ${tool}|bin/${tool}`));
  assert.match(selfHostContainerOptions().setupCommand, /command -v effect-ci/);
  // No sudo: containers run with no_new_privs, so it could never work.
  assert.doesNotMatch(options.setupCommand, /sudo/);
  // A BYO Dockerfile is the named image "workspace", provisioned the same way.
  assert.equal(selfHostContainerOptions("workspace").image, "workspace");
});

test("a baked image's effect-ci CLI is kept only at the host's version", () => {
  const line = selfHostContainerOptions(undefined, "0.1.2").setupCommand.split("\n").find(line => line.includes("effect-ci@0.1.2"))!;
  const bin = mkdtempSync(join(tmpdir(), "effect-ci-cli-"));
  try {
    writeFileSync(join(bin, "npm"), "#!/bin/sh\necho installed $*\n", { mode: 0o755 });
    const run = (version: string) => {
      writeFileSync(join(bin, "effect-ci"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
      return execFileSync("/bin/sh", ["-c", line], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin` } });
    };
    assert.equal(run("0.1.2"), "");
    assert.match(run("0.1.1"), /installed .*effect-ci@0\.1\.2/);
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

test("the host deploy builds every CI.image Dockerfile its workflows name, by content", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-images-"));
  const named = (path: string) => `yield* CI.image(new URL(${JSON.stringify(path)}, import.meta.url))`;
  try {
    const dockerfile = "FROM node:24\nRUN apt-get install docker.io\n";
    // a keeps its Dockerfile in a helper directory; b keeps it beside ci.ts.
    mkdirSync(join(root, "a/.agents/ci"), { recursive: true });
    writeFileSync(join(root, "a/.agents/ci/Dockerfile"), dockerfile);
    writeFileSync(join(root, "a/.agents/ci.ts"), named("./ci/Dockerfile"));
    mkdirSync(join(root, "b/.agents"), { recursive: true });
    writeFileSync(join(root, "b/.agents/Dockerfile"), dockerfile);
    writeFileSync(join(root, "b/.agents/ci.ts"), named("./Dockerfile"));
    mkdirSync(join(root, "node_modules/x/.agents"), { recursive: true });
    writeFileSync(join(root, "node_modules/x/.agents/ci.ts"), named("./missing"));
    // Identical Dockerfiles are one image, named as the run names it; paths resolve from the workflow file.
    const images = workflowImages(root);
    assert.equal(images.length, 1);
    assert.equal(images[0]!.name, CIInternal.imageName(dockerfile));
    assert.equal(images[0]!.dockerfile, join(root, "a/.agents/ci/Dockerfile"));
    assert.match(images[0]!.name, /^image-[0-9a-f]{12}$/);
    writeFileSync(join(root, "a/.agents/ci/build.ts"), named("./Dockerfil"));
    assert.throws(() => workflowImages(root), /a\/\.agents\/ci\/build\.ts: CI\.image\(new URL\("\.\/Dockerfil", import\.meta\.url\)\) must name a Dockerfile/);
    rmSync(join(root, "a/.agents/ci/build.ts"));
    writeFileSync(join(root, "b/.agents/ci.ts"), named("./Dockerfil"));
    assert.throws(() => workflowImages(root), /b\/\.agents\/ci\.ts: CI\.image/);
    writeFileSync(join(root, "b/.agents/ci.ts"), named("../../a/.agents/ci/Dockerfile"));
    assert.throws(() => workflowImages(root), /inside the project/);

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
      assert.deepEqual(requiredImage(required, "a"), { image: images[0]!.name, path: "a/.agents/ci/Dockerfile" });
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

test("this repository's container recipes name four CI.image images", () => {
  // traced-cache's Dockerfile matches customize-container's, so they share one image.
  const images = workflowImages(fileURLToPath(new URL("../../../examples", import.meta.url)));
  assert.deepEqual(images.map(image => image.dockerfile.split("/examples/")[1]).sort(), [
    "cloudflare-toolchain/.agents/Dockerfile", "customize-container/.agents/ci/Dockerfile",
    "docker-in-docker/.agents/ci/Dockerfile", "system-package/.agents/Dockerfile",
  ]);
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
      const project = setupProject(checkout, ".");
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
    // Reuse the tracked no-dependency fixture's locked package-manager identity.
    writeFileSync(join(project, "pnpm-lock.yaml"),
      readFileSync(new URL("../../../examples/node-pnpm/pnpm-lock.yaml", import.meta.url), "utf8"));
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
          const local = command.command.replaceAll("/opt/effect-ci/src/hosted.ts",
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
    assert.equal(commands.filter((command) => command.command.includes("install")).length, 1);
    assert.ok(commands.find((command) => command.command.includes("install"))?.command.includes("--frozen-lockfile"));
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
  prepareStep?: (stepId: string, options: CI.StepOptions) => void) => {
  let runCheckouts = 0;
  const commands: Array<{ readonly stepId: string; readonly command: string; readonly started: number; readonly ended: number;
    readonly secrets: ReadonlyArray<string>; readonly stdout?: string }> = [];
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
  let outputs: Readonly<Record<string, unknown>> = {};
  try {
    await CI.runPromise(program.workflow, {
      onAttempt: attempt => { outputs = attempt.outputs; },
      output: "silent",
      ci: true,
      source: { checkout: Effect.sync(() => { runCheckouts++; return CI.Workspace.local(project); }) },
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
          const code = command.includes(checkRunMarker) ? exitCode(stepId) : undefined;
          if (code !== undefined) {
            commands.push({ stepId, command, started, ended: started, secrets });
            return resolve({ exitCode: code, stdout: "", stderr: "effect-ci: superseded\n" });
          }
          execFile("/bin/sh", ["-c", command.replaceAll("/opt/effect-ci/src/hosted.ts", cli)], {
            cwd: checkout(stepId, workspace.cwd), encoding: "utf8", timeout: 60_000,
            // Each Container has its own Docker (or none): this machine's changes under the tests.
            env: launchEnvironment({ PATH: process.env.PATH!, DOCKER_HOST: "unix:///nonexistent", CHECK_SECONDS: "1", ...granted, ...(secrets.length ? { EFFECT_CI_ENV: Object.keys(granted).join(",") } : {}) },
              (request as { readonly environment?: Record<string, string> }).environment),
          }, (error, stdout, stderr) => {
            commands.push({ stepId, command, started, ended: Date.now(), secrets, stdout });
            resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
          });
        })),
      },
    });
  } catch (error) { failure = error; }
  finally { for (const copy of copies.values()) rmSync(copy, { recursive: true, force: true }); }
  return { commands, failure, outputs, runCheckouts };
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

// COST-1: the host's Containers default to 4 GiB; a check whose step sets `memory` gets its own size.
test("a check's Container gets the memory its step asks for; the others keep the host default", async () => {
  const project = twoChecks();
  try {
    const ci = join(project, ".agents/ci.ts");
    writeFileSync(ci, readFileSync(ci, "utf8").replace(`return yield* workspace.exec("node check.mjs b")
})`, `return yield* workspace.exec("node check.mjs b")
}, { memory: "6 GiB" })`));
    const prepared = new Map<string, CI.StepOptions["memory"]>();
    const { failure } = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20 }),
      undefined, (stepId, options) => { prepared.set(stepId, options.memory); });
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

test("a project's checks are the actions nothing else runs on its way; ordering and rollbacks hold", () => {
  const node = (id: string, dependencies: ReadonlyArray<string> = [], extra: object = {}) => ({ id, dependencies, after: [], ...extra });
  const nodes = [
    node("checkout"), node("install", ["checkout"]), node("lint", ["install"]), node("unit tests", ["install"]),
    node("build", ["install"], { secrets: ["NPM_TOKEN"] }), node("deploy", ["build"], { after: ["unit tests"], secrets: ["CLOUDFLARE_API_TOKEN"] }),
    node("restore", ["checkout"], { rollbackFor: "deploy" }),
    node("e2e", ["build"], { optional: true }),
  ];
  // What `effect-ci run` selects: export names, each the action its own plan runs.
  const targets = { lint: "lint", test: "unit tests", build: "build", deploy: "deploy", e2e: "e2e" };
  const planned = (goals: ReadonlyArray<string> = [], exported: object = targets) => plannedChecks({ plan: { plan: { nodes } }, targets: exported }, goals);
  assert.deepEqual(planned(), [
    { target: "lint", stepId: "lint", after: [], optional: false, secrets: [] },
    { target: "test", stepId: "unit tests", after: [], optional: false, secrets: [] },
    // Its prerequisites' secrets too: one `effect-ci run deploy` runs build on its way.
    { target: "deploy", stepId: "deploy", after: ["unit tests"], optional: false, secrets: ["CLOUDFLARE_API_TOKEN", "NPM_TOKEN"] },
    { target: "e2e", stepId: "e2e", after: [], optional: true, secrets: ["NPM_TOKEN"] },
  ]);
  // Goals: only those, and a goal another goal runs on its way is not run twice.
  assert.deepEqual(planned(["build", "deploy"])?.map(check => check.target), ["deploy"]);
  // A check `effect-ci run` can't select (not exported) runs the whole workflow instead.
  assert.equal(planned([], { lint: "lint", test: "unit tests", deploy: "deploy" }), undefined);
  // A project action named like a host step keeps its target, under another step name.
  assert.deepEqual(plannedChecks({ plan: { plan: { nodes: [node("checkout")] } }, targets: { checkout: "checkout" } }, []),
    [{ target: "checkout", stepId: "checkout (check)", after: [], optional: false, secrets: [] }]);
  assert.equal(plannedChecks({ plan: { ok: false, error: { code: "CI_UNKNOWN_TARGET" } }, targets: {} }, []), undefined);
});

/** A Git project whose `deploy` yields an untraced `test` (which yields `prepare`): each logs its runs outside the checkout. */
const deployAfterTest = (test = `echo test >> "$LOG"`, always = false, exported = true) => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-host-prerequisite-"));
  const project = join(directory, "project"), log = join(directory, "log");
  mkdirSync(join(project, ".agents"), { recursive: true });
  writeFileSync(log, "");
  writeFileSync(join(project, ".agents/ci.ts"), `import * as CI from "@effect-ci/ci"
const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
${exported ? "export " : ""}const test = CI.step("unit test", function* () {
  yield* (yield* checkout).exec(${JSON.stringify(test.replaceAll("$LOG", log))}, { trace: false })
  return { version: "1.2.3" }
})${always ? ".pipe(CI.always)" : ""}
export const deploy = CI.step("deploy", function* () {
  const { version } = yield* test
  yield* (yield* checkout).exec(\`echo deploy \${version} >> "${log}"\`)
})
export default CI.workflow("ci", () => deploy)
`);
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: project, encoding: "utf8" }).trim();
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "one");
  return { project, commit: git("rev-parse", "HEAD"), ran: () => readFileSync(log, "utf8").trim().split("\n"),
    remove: () => rmSync(directory, { recursive: true, force: true }) };
};
const hostWith = (passed?: NonNullable<Parameters<typeof standaloneProgram>[7]>["passed"], force?: true) =>
  standaloneProgram(".", [], undefined, undefined, force, undefined, undefined, { containers: 20, ...(passed ? { passed } : {}) });

for (const exported of [true, false]) test(`a step that yields an untraced check runs it 0 times in its own Container and gets the value it returns (${exported ? "" : "not "}exported)`, async () => {
  const { project, commit, ran, remove } = deployAfterTest(undefined, false, exported);
  const target = exported ? "$r run test " : "$r run 'unit test' ";
  try {
    const asked: Array<{ readonly stepId: string; readonly command: string }> = [];
    const { commands, failure } = await runHost(project, hostWith({ commit, lookup: async check => { asked.push(check); return true; } }));
    assert.equal(failure, undefined, String(failure));
    assert.deepEqual(ran(), ["test", "deploy 1.2.3"]);
    // The host asked about exactly the command that ran the check, whose last line says it left no files.
    const test = commands.find(({ stepId, command }) => stepId === "unit test" && command.includes(target))!;
    assert.deepEqual(asked.map(({ stepId, command }) => [stepId, command]), [["unit test", test.command]]);
    assert.equal(test.stdout?.trimEnd().split("\n").at(-1), CIInternal.wroteNoFiles);
    // The evidence is in the command's host-set environment: never in its text (the check's key) or a file.
    assert.ok(commands.every(({ command }) => !command.includes("EFFECT_CI_PASSED_STEPS") && !command.includes(commit)));
  } finally { remove(); }
});

test("a prerequisite with no evidence, or evidence for another commit, runs in the dependent's Container as before", async () => {
  for (const passed of [(commit: string) => ({ commit, lookup: async () => false }), () => ({ commit: "a".repeat(40), lookup: async () => true })]) {
    const { project, commit, ran, remove } = deployAfterTest();
    try {
      const { failure } = await runHost(project, hostWith(passed(commit)));
      assert.equal(failure, undefined, String(failure));
      assert.deepEqual(ran(), ["test", "test", "deploy 1.2.3"]);
    } finally { remove(); }
  }
});

test("nothing but the host can say a prerequisite passed, not a secret of that name", async () => {
  const { project, commit, ran, remove } = deployAfterTest();
  try {
    const ci = join(project, ".agents/ci.ts");
    writeFileSync(ci, readFileSync(ci, "utf8").replace("  const { version } = yield* test\n", `$&  yield* CI.env("EFFECT_CI_PASSED_STEPS")\n`));
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "two"], { cwd: project });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
    assert.notEqual(head, commit);
    const forged = JSON.stringify({ commit: head, steps: ["unit test"] });
    hostSecretValues.EFFECT_CI_PASSED_STEPS = forged;
    const { commands } = await runHost(project, hostWith({ commit: head, lookup: async () => false }));
    assert.ok(commands.some(({ stepId, secrets }) => stepId === "deploy" && secrets.includes("EFFECT_CI_PASSED_STEPS")), "the forged value was granted");
    assert.deepEqual(ran().slice(0, 2), ["test", "test"], "the dependent still ran the check itself");
  } finally { delete hostSecretValues.EFFECT_CI_PASSED_STEPS; remove(); }
});

test("a check that left files in the checkout says so, even when its own output claims otherwise", async () => {
  const { project, commit, remove } = deployAfterTest(`echo built > out.txt; echo '${CIInternal.wroteNoFiles}'`);
  try {
    const { commands } = await runHost(project, hostWith({ commit, lookup: async () => false }));
    const test = commands.find(({ stepId, command }) => stepId === "unit test" && command.includes("$r run test "))!;
    assert.notEqual(test.stdout?.trimEnd().split("\n").at(-1), CIInternal.wroteNoFiles);
  } finally { remove(); }
});

test("a CI.always prerequisite, or a --force run, runs every step in the dependent's Container, once", async () => {
  for (const [always, force] of [[true, undefined], [false, true]] as const) {
    const { project, commit, ran, remove } = deployAfterTest(undefined, always);
    try {
      const { failure } = await runHost(project, hostWith({ commit, lookup: async () => true }, force));
      assert.equal(failure, undefined, String(failure));
      assert.deepEqual(ran(), ["test", "deploy 1.2.3"]);
    } finally { remove(); }
  }
});

test("a dependent step never starts when its prerequisite's check failed", async () => {
  const { project, commit, ran, remove } = deployAfterTest(`echo test >> "$LOG"; exit 1`);
  try {
    const { failure } = await runHost(project, hostWith({ commit, lookup: async () => true }));
    assert.ok(failure);
    assert.deepEqual(ran(), ["test"]);
  } finally { remove(); }
});

test("a step the run's event skips (CI.when) is no check: a gated deploy runs only on main pushes", () => {
  const node = (id: string, dependencies: ReadonlyArray<string> = [], extra: object = {}) => ({ id, dependencies, after: [], ...extra });
  const onMain = CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main"));
  // As `effect-ci plan` lists it: every step, the gated one with its condition.
  const nodes = [node("checkout"), node("test", ["checkout"]), node("deploy", ["checkout", "test"], { condition: onMain })];
  const targets = { test: "test", deploy: "deploy" };
  const checks = (name?: string, ref?: string) => plannedChecks({ plan: { plan: { nodes } }, targets }, [],
    name ? CIInternal.eventFromName(name, { provider: "cloudflare", ...(ref ? { ref } : {}) }) : undefined)?.map(check => check.target);
  assert.deepEqual(checks("push", "refs/heads/main"), ["deploy"]);
  assert.deepEqual(checks("push", "refs/heads/feat"), ["test"]);
  assert.deepEqual(checks("merge_group", "refs/heads/effect-ci-queue/main/abc"), ["test"]);
  assert.deepEqual(checks("schedule", "refs/heads/main"), ["test"]);
  // Without a known event (a direct workflow binding), nothing is filtered, as before.
  assert.deepEqual(checks(), ["deploy"]);
});

test("a landing that deploys runs 0 checks in the deploy's Container: the deploy runs after the checks, not with them", () => {
  const node = (id: string, dependencies: ReadonlyArray<string> = [], extra: object = {}) => ({ id, dependencies, after: [], ...extra });
  const onMain = CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main"));
  // .agents/ci.ts's Push handler: `yield* validate; yield* CI.when(mainPush, deployHost)`, and deploy host
  // depends on install only. Its checks are their own (reused from the queue run's receipts); were they
  // its dependencies, its one Container would run every untraced test again.
  const nodes = [node("checkout"), node("install", ["checkout"]), node("build", ["install"]),
    node("test", ["install"], { commands: [{ command: "node --test", trace: false }] }),
    node("deploy host", ["install"], { after: ["build", "test"], condition: onMain })];
  const checks = plannedChecks({ plan: { plan: { nodes } }, targets: { build: "build", test: "test", deployHost: "deploy host" } }, [],
    CIInternal.eventFromName("push", { provider: "cloudflare", ref: "refs/heads/main" }))!;
  assert.deepEqual(checks.map(check => [check.target, check.after, check.untraced ?? false]),
    [["build", [], false], ["test", [], true], ["deployHost", ["build", "test"], false]]);
});

test("a plan that needs a CI.image fails its step with CI_IMAGE_REQUIRED, so the run starts again in that image before running anything", async () => {
  const message = 'CI_IMAGE_REQUIRED: this workflow runs in the host\'s "image-da9a5838c418" image (.agents/ci/deploy-host.Dockerfile), not "default"';
  const failed = await Effect.runPromise(Effect.flip(imageRequired({ plan: { ok: false, error: { code: "CI_WORKFLOW_FAILED", message } } })));
  assert.equal(failed.message, message);
  assert.deepEqual(requiredImage(failed), { image: "image-da9a5838c418", path: ".agents/ci/deploy-host.Dockerfile" });
  await Effect.runPromise(imageRequired({ plan: { ok: true, plan: { nodes: [] } } }));
  await Effect.runPromise(imageRequired({ plan: { ok: false, error: { code: "CI_UNKNOWN_TARGET", message: "no such target" } } }));
});

test("a check whose run has a trace: false command runs untraced on the host", () => {
  const node = (id: string, dependencies: ReadonlyArray<string> = [], commands: ReadonlyArray<object> = []) => ({ id, dependencies, after: [], commands });
  // .agents/ci.ts's shape: install feeds both; test's suite starts effect-ci and its tracer itself.
  const nodes = [node("checkout"), node("install", ["checkout"], [{ command: "pnpm install" }]),
    node("build", ["install"], [{ command: "pnpm build" }]), node("test", ["install"], [{ command: "node --test", trace: false }])];
  const checks = plannedChecks({ plan: { plan: { nodes } }, targets: { build: "build", test: "test" } }, []);
  assert.deepEqual(checks, [
    { target: "build", stepId: "build", after: [], optional: false, secrets: [] },
    { target: "test", stepId: "test", after: [], optional: false, untraced: true, secrets: [] },
  ]);
});

test("a check asks for the most memory any step it runs asks for, prerequisites included", () => {
  const node = (id: string, dependencies: ReadonlyArray<string> = [], memory?: string) =>
    ({ id, dependencies, after: [], ...(memory ? { options: { memory } } : {}) });
  const nodes = [node("checkout"), node("install", ["checkout"], "2 GiB"), node("lint", ["install"]),
    node("test", ["install"], "6 GiB"), node("docs", ["install"], "64 GiB"), node("odd", ["install"], "lots")];
  const memory = Object.fromEntries((plannedChecks({ plan: { plan: { nodes } },
    targets: { lint: "lint", test: "test", docs: "docs", odd: "odd" } }, []) ?? []).map(check => [check.target, check.memory]));
  // lint inherits install's 2 GiB; docs is clamped to 12 GiB; a malformed value asks for nothing more.
  assert.deepEqual(memory, { lint: "2 GiB", test: "6 GiB", docs: "12 GiB", odd: "2 GiB" });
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
              execFileSync("/bin/sh", ["-c", command.command.replace("$r run", `sh ${cli}`)], { cwd: command.workspace.cwd, stdio: "pipe" });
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

/** A run whose sandbox answers `sandbox`: the commands it ran, and what each step returned. */
const runSandboxed = async (sandbox: Awaited<ReturnType<NonNullable<StandaloneOptions["planInIsolate"]>>>) => {
  const project = twoChecks();
  try { return await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 20, planInIsolate: async () => sandbox })); }
  finally { rmSync(project, { recursive: true, force: true }); }
};

test("a workflow that exports no step runs whole from its sandbox plan: no Container plans it", async () => {
  const node = { id: "build", after: [], dependencies: [], secrets: ["TOKEN"] };
  const { commands, failure } = await runSandboxed({ planned: { plan: { plan: { nodes: [node] } }, targets: {} }, reads: [], dirs: [], goals: [] });
  assert.equal(failure, undefined, String(failure));
  assert.ok(!planCommands(commands).includes("plan"), "the workflow only runs");
  assert.equal(commands.filter(({ command }) => command.includes("$r run")).length, 1);
});

test("a plan the sandbox refuses is made in a Container, and the push output says why", async () => {
  const { commands, failure, outputs } = await runSandboxed({ refused: ".agents/ci.ts imports zod, which the sandbox doesn't have" });
  assert.equal(failure, undefined, String(failure));
  assert.ok(planCommands(commands).includes("plan"));
  assert.deepEqual(eventLines({ type: "step_completed", output: { kind: "value", data: outputs["project workflow"] } }),
    ["planned in a Container, not the sandbox: .agents/ci.ts imports zod, which the sandbox doesn't have"]);
});

test("a sandbox plan that needs a CI.image fails its step before any Container starts, so the host starts the run again in it", async () => {
  const message = `CI_IMAGE_REQUIRED: this workflow runs in the host's "image-da9a5838c418" image (.agents/ci/deploy-host.Dockerfile), not "default"`;
  const { commands, failure } = await runSandboxed({ planned: { plan: { plan: { nodes: [] }, error: { message } }, targets: {} }, reads: [], dirs: [], goals: [] });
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
    const plans = { lookup: async () => undefined, save: async () => {} };
    const run = async (sandbox: boolean) => {
      const freed: number[] = [];
      const result = await runHost(project, standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, {
        containers: 20, plans, ...(sandbox ? { planInIsolate: async () => ({ planned, reads: [".agents/ci.ts"], dirs: [], goals: [] }) } : {}),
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
