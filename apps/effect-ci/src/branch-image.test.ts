// A CI.image is started for its content, which the host reads from the run's own commit. The name a
// workflow gives it is a label any branch can choose (REVIEW-1's finding 4).
import { plannedSteps } from "./plan.test-support.ts";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildFailure } from "./check-failure.ts";
import { dependencySlot, imageFoundation, type Dependencies } from "./dependency-image.ts";
import { committedImage } from "./image-source.ts";
import { run } from "./standalone-run.test-support.ts";
import { BranchState, runSuperseded } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { commitChecks } from "./commit-checks.ts";
import { installedBy, setupDone, standaloneSetup } from "./standalone-program.ts";
import { buildCommand } from "./host-images.ts";
import { buildContext, deployedContent } from "../workflow-images.ts";

registerHooks({ resolve: (specifier, context, next) => specifier === "cloudflare:workers"
  ? { url: "data:text/javascript,export const tracing={startSpan:()=>({spanContext(){},setAttribute(){},end(){}}),withActiveSpan:(_,work)=>work()};export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}", shortCircuit: true } : next(specifier, context) });
const { Host } = await import("./host-object.ts") as unknown as { readonly Host: new (ctx: object, env: object) =>
  { readonly buildsDependencyImage: (slot: string, name: string) => Promise<boolean>; readonly usesDependencyImage: (slot: string) => Promise<void>;
    readonly failDependencyImage: (slot: string, failed: { name: string; run: string; why: string }) => Promise<void>;
    readonly buildingDependencyImage: (slot: string, building: { name: string; run: string; at: number }) => Promise<void>; readonly dependencyImage: (slot: string) => Promise<object | undefined> } };
const account = "0db135ec469e2f216fcea26426f29755";
type Files = Readonly<Record<string, string | { readonly link: string }>>;

/** A real Git repository, read as the host reads Artifacts. */
const repository = (t: TestContext) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-image-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const types: Record<string, string> = { "040000": "tree", "100644": "blob", "100755": "exec", "120000": "symlink", "160000": "gitlink" };
  const source = {
    readCommit: async (revision: string) => ({ treeHash: git("rev-parse", `${revision}^{tree}`) }),
    readTree: async (hash: string): Promise<{ name: string; type: string; hash: string }[] | null> => git("ls-tree", hash).split("\n").filter(Boolean).map(line => {
      const [meta, name] = line.split("\t") as [string, string];
      return { name, type: types[meta.split(" ")[0]!]!, hash: meta.split(" ")[2]! };
    }),
    readBlob: async (hash: string) => new Response(git("cat-file", "blob", hash)),
  };
  /** A commit whose tree is exactly `files`. */
  const commit = (files: Files, message = "c") => {
    git("rm", "-rqf", "--ignore-unmatch", ".");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      if (typeof content === "string") writeFileSync(join(root, path), content); else symlinkSync(content.link, join(root, path));
    }
    git("add", "-A"); git("commit", "-qm", message, "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  return { root, git, commit, source };
};

const path = ".agents/ci/Dockerfile";
const main: Files = { [path]: "FROM node:24\nRUN echo main\n", "app.txt": "1" };

/** A host with a registry: an image's digest is the Dockerfile its build really read. */
const host = (t: TestContext) => {
  const repositories = new Map<string, ReturnType<typeof repository>>();
  const repo = (name: string) => { let found = repositories.get(name); if (!found) repositories.set(name, found = repository(t)); return found; };
  const records = new Map<string, string>(), registry = new Map<string, string>(), builds: string[] = [];
  const counted = new Map<string, unknown>(), hosted = new Host({ storage: { get: async (key: string) => counted.get(key), put: async (key: string, value: unknown) => { counted.set(key, value); } }, exports: {} }, {});
  /** Builds the host started, and those that still run (they never end here). */
  const started: string[] = [], running = new Set<string>(), created: { id: string; params: { build: { image: string }; dependencyBuild: Dependencies } }[] = [];
  const store = {
    recordImage: async (name: string, ref: string) => { records.set(name, ref); }, useImage: async (name: string) => records.get(name),
    builtImages: async () => [],
    // Receipts, and what a check asks its branch's records for.
    forRepository: async () => [...signed.values()], add: async (_repo: string, key: string, receipt: unknown) => { signed.set(key, receipt); },
    latest: async (key: string) => { keys.push(key); },
    // Its dependency image, once a landed run asked for one.
    landed: async (_repo: string, branch: string) => branch === "main", landings: async () => landings,
    create: async ({ id, params }: { id: string; params: { build: { image: string }; dependencyBuild: Dependencies } }) => {
      started.push(id); created.push({ id, params });
      baked.set(dependencySlot("app", params.dependencyBuild.base), { name: params.build.image, ref: params.dependencyBuild.base ? ownRef : bakedRef, key: params.dependencyBuild.key, foundation: imageFoundation(params.dependencyBuild.base) });
    },
    setDependencyImage: async (slot: string, image: { name: string; ref: string; key: string; foundation: string }) => { baked.set(slot, image); }, replacedDependencyImages: async () => [],
    dependencyImage: async (slot: string) => ({ ...await hosted.dependencyImage(slot), ...(baked.has(slot) ? { image: baked.get(slot) } : {}) }),
    buildsDependencyImage: (slot: string, name: string) => hosted.buildsDependencyImage(slot, name), usesDependencyImage: (slot: string) => hosted.usesDependencyImage(slot),
    failDependencyImage: (slot: string, failed: { name: string; run: string; why: string }) => hosted.failDependencyImage(slot, failed),
    buildingDependencyImage: (slot: string, building: { name: string; run: string; at: number }) => hosted.buildingDependencyImage(slot, building),
    get: async (id: string) => { if (id.startsWith("dependencies-") && !running.has(id)) throw Error("instance.not_found"); return { status: async () => ({ status: "running" }) }; },
  };
  const baked = new Map<string, { name: string; ref: string; key: string; foundation: string }>(), signed = new Map<string, unknown>(), keys: string[] = [];
  const bakedRef = `registry.cloudflare.com/${account}/acme-ci-images@sha256:${"d".repeat(64)}`;
  /** The one built on the project's own CI.image. */
  const ownRef = bakedRef.replace(/d{64}$/, "e".repeat(64));
  const digest = (text: string) => `sha256:${createHash("sha256").update(text.trim()).digest("hex")}`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/credentials")) return Response.json({ success: true, result: { username: "u", password: "p" } });
    if (url.endsWith("/image-preparations")) return Response.json({ success: true, result: { status: "ready" } });
    const tag = url.match(/\/manifests\/([^/]+)$/)?.[1];
    assert.ok(tag && init.method === "HEAD", `${init.method} ${url}`);
    return registry.has(tag) ? new Response(null, { headers: { "docker-content-digest": registry.get(tag)! } }) : new Response(null, { status: 404 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  let runs = 0;
  /** With `supersedes`, each check runs with its branch's records, as in its Container: what ran, as `<step>@<commit>`. */
  const landings: string[] = [], ran: string[] = [], branches = new Map<string, BranchState>();
  const storage = () => {
    const values = new Map<string, unknown>();
    return { get: async (key: string) => values.get(key), delete: async (keys: string | ReadonlyArray<string>) => { for (const key of [keys].flat()) values.delete(key); },
      put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
      list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))) } as unknown as ConstructorParameters<typeof BranchState>[0];
  };
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  const platform = (name: string) => ({ EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", EFFECT_CI_DEPLOY_ACCOUNT_ID: account, CLOUDFLARE_CONTAINERS_TOKEN: "containers", EFFECT_CI_RECEIPT_KEY: receiptKey,
    ARTIFACTS: { get: async () => ({ ...repo(name).source, info: async () => ({ defaultBranch: "main" }), log: async () => [], readBlob: async (hash: string) => new Response(repo(name).git("cat-file", "blob", hash)), createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) } });
  /** A run the host created itself, with the parameters it created it with: every command, by its Container. */
  const runCreated = async ({ id, params }: { id: string; params: object }, fails = false, files?: (name: string, path: string) => Promise<string | undefined>) => {
    const commands: string[] = [];
    const result = await run(params, { store, environment: platform("app"), plan: () => checksPlan, ...(files ? { files } : {}), onCommand: (_, command) => {
      commands.push(command);
      const tag = command.match(/docker push "[^"]*:([^":]+)"/)?.[1];
      if (tag) registry.set(tag, digest(tag));
    }, ...(fails ? { onLaunch: async ({ command }) => /^docker build /m.test(command) ? { exitCode: 1, stdout: "", stderr: buildOutput } : undefined } : {}) }, id);
    return { ...result, commands };
  };
  /** The run of `revision`, whose workflow asks for `label` built from `dockerfile`: the image its checks started from. */
  const push = async (name: string, revision: string, label: string | undefined, dockerfile = path, ref = "refs/heads/main", images?: string, environment: object = {}, queue = false,
    /** A check's result, instead of a pass; the run may then fail. */
    results?: (target: string) => object | undefined, supersedes = false) => {
    const { git } = repo(name);
    let built: string | undefined, receipts: number | undefined;
    keys.length = 0;
    const before = builds.length;
    const result = await run({ repository: `https://${account}.artifacts.cloudflare.net/git/acme/${name}.git`, revision, ...(queue ? { ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } } : { ref }) }, {
      environment: { ...platform(name), ...(images ? { EFFECT_CI_IMAGES: images } : {}), ...environment },
      store, report: passed,
      ...(supersedes ? { object: (name: string, id: string) => name === "Branch" ? branch(id) : undefined, onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => supersede &&
        runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
          execute: async () => { ran.push(`${stepId}@${revision}`); return { exitCode: 0, stdout: "", stderr: "" }; }, readFile: async () => undefined }) } : {}),
      ...(results ? { onLaunch: async launch => results(/# effect-ci run (\S+)/.exec(launch.command)?.[1] ?? "") } : {}),
      plan: container => !label || container.includes(":image-") ? checksPlan : JSON.stringify({ plan: { plan: { nodes: [] },
        error: { message: `CI_IMAGE_REQUIRED: this workflow runs in the host's "${label}" image (${dockerfile}), not "default"` } } }),
      onCommand: (container, command) => {
        const handed = container.endsWith(":step=check-a") && command.match(/trusted-evidence\.json <<'EFFECT_CI_EOF'\n(.*)\n/)?.[1];
        if (handed) receipts = JSON.parse(handed).length;
        const [, staged] = command.match(/^c=\$\(mktemp -d\) && tar -C '([^']+)' /) ?? [], own = command.match(/--file "\$c\/([^"]+)"/)?.[1];
        const file = staged ? `${staged}/${own}` : command.match(/^docker build .*--file '([^']+)'/)?.[1];
        if (file) { built = digest(git("show", `${revision}:${file}`)); builds.push(`${name} ${file}`); }
        const tag = command.match(/docker push "[^"]*:([^":]+)"/)?.[1];
        if (tag) registry.set(tag, built!);
      },
    }, `run-${++runs}`);
    if (!results) assert.equal(result.failure, undefined, String(result.failure));
    const image = [...result.images].find(([container]) => container.endsWith(":step=check-a"))?.[1];
    return { image, built: builds.length - before, receipts, record: keys[0], failure: result.failure, output: result.output, ends: result.ends,
      steps: Object.fromEntries([...result.images].flatMap(([container, image]) => container.includes(":step=") ? [[container.split(":step=")[1]!, image]] : [])) };
  };
  return { repo, push, landings, ran, branches, started, created, runCreated, digest, running, baked, bakedRef, ownRef, is: (image: string | undefined, text: string) => image?.endsWith(digest(text)) };
};
const receiptKey = JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }));
const passed = JSON.stringify({ subject: { workflowId: "ci", stepId: "check-a", task: "a", command: "node a.mjs", scope: "inputs" },
  evidence: { root: ".", inputs: {}, env: {}, set: [] } });
const checksPlan = JSON.stringify({ plan: plannedSteps([{ id: "check-a", target: "checkA", dependencies: [], after: [] }]) });

test("a branch that builds its own image under the name of main's never gives main that image", async t => {
  const { repo, push, is } = host(t);
  const { commit } = repo("app");
  const evil = "FROM node:24\nRUN echo evil\n", own = main[path] as string;
  const branch = commit({ ...main, "evil/Dockerfile": evil }, "branch");
  const landed = commit(main, "main");
  const label = "image-0123456789ab";
  const first = await push("app", branch, label, "evil/Dockerfile", "refs/heads/evil");
  assert.ok(is(first.image, evil), "the branch's own run gets its own image");
  const mains = await push("app", landed, label);
  assert.ok(is(mains.image, own), `main starts in an image built from its own Dockerfile, not ${mains.image}`);
  assert.equal(mains.built, 1);
  // And the branch's next run doesn't get main's by asking for main's name.
  assert.ok(is((await push("app", branch, label, "evil/Dockerfile", "refs/heads/evil")).image, evil));
});

test("an unchanged image is reused by later commits; changed content, another repository or unreadable content is built", async t => {
  const { repo, push, is } = host(t);
  const label = "image-0123456789ab", own = main[path] as string;
  const { commit, source } = repo("app");
  const first = await push("app", commit(main), label);
  const again = await push("app", commit({ ...main, "app.txt": "2" }), label);
  assert.deepEqual([first.built, again.built], [1, 0], "same Dockerfile and context: reused");
  assert.equal(again.image, first.image);
  assert.equal((await push("app", commit({ ...main, ".agents/ci/ci.ts": "x" }), label)).built, 0, "no file it copies: reused");
  assert.equal((await push("app", commit({ ...main, [path]: `${own}RUN --mount=target=/src cp /src/tool.sh /\n`, ".agents/ci/tool.sh": "x" }), label)).built, 1);
  assert.equal((await push("app", commit({ ...main, [path]: `${own}RUN --mount=target=/src cp /src/tool.sh /\n`, ".agents/ci/tool.sh": "y" }), label)).built, 1, "a file its build can read, though no COPY names it");
  assert.equal((await push("other", repo("other").commit(main), label)).built, 1, "another repository builds its own");
  source.readTree = async () => null;
  const unread = await push("app", commit(main), label);
  assert.equal(unread.built, 1, "the host can't tell: built again");
  assert.ok(is(unread.image, own));
});

test("an image the host's deploy built is started only for the content it was built from", async t => {
  const { repo, push } = host(t);
  const { commit, root } = repo("app");
  const landed = commit(main);
  const bound = "image-aaaaaaaaaaaa", content = (await deployedContent({ name: bound, dockerfile: join(root, path) }))?.key;
  assert.ok(content);
  const deployed = await push("app", landed, bound, path, "refs/heads/main", `${bound}=${content}`);
  assert.deepEqual([deployed.image, deployed.built], [bound, 0]);
  const branch = commit({ ...main, [path]: "FROM node:24\nRUN echo evil\n" });
  assert.equal((await push("app", branch, bound, path, "refs/heads/evil", `${bound}=${content}`)).built, 1, "claiming its name isn't enough");
});

test("the host and its deploy name a Dockerfile's content alike: what its build is given, and never content they can't see", async t => {
  const { root, git, commit, source } = repository(t);
  const both = async (file = path) => {
    const committed = await committedImage(source, git("rev-parse", "HEAD"), file);
    assert.deepEqual(await deployedContent({ name: "x", dockerfile: join(root, file) }), committed);
    return committed;
  };
  /** Commits, and says whether that is another image than the last one. */
  let last: string | undefined;
  const changed = async (files: Files, file?: string) => { commit(files); const { key } = (await both(file))!, before = last; last = key; return key !== before; };
  await changed(main);
  assert.equal(await changed({ ...main, "app.txt": "2" }), false, "a file outside its directory");
  assert.equal(await changed({ ...main, ".agents/ci/ci.ts": "1" }), false, "a file beside it that it doesn't copy");
  assert.equal(await changed({ ...main, ".gitattributes": "* text eol=crlf\n" }), true);
  assert.equal(await changed({ ...main, ".agents/.gitattributes": "* text eol=crlf\n" }), true);
  assert.equal(await changed({ ...main, ".agents/ci/.gitattributes": "* text eol=crlf\n" }), true);

  const copies = { [path]: "# syntax=docker/dockerfile:1\nFROM node:24 AS a\nCOPY --chown=node:node lock.yaml \\\n  # why\n  ./tools /x/\nCOPY [\"conf/*.json\", \"/x/\"]\nADD https://example.invalid/a.tgz /x/\nRUN --mount=type=cache,target=/c true\nCOPY --from=a /bin/x /bin/x\n",
    ".agents/ci/lock.yaml": "1", ".agents/ci/tools/deep/run.sh": "1", ".agents/ci/conf/a.json": "1", ".agents/ci/ci.ts": "1" };
  await changed(copies);
  assert.deepEqual((await both())!.inputs, ["Dockerfile", "conf", "lock.yaml", "tools"]);
  assert.equal(await changed({ ...copies, ".agents/ci/ci.ts": "2" }), false);
  for (const [file, text] of Object.entries({ "lock.yaml": "2", "tools/deep/run.sh": "2", "tools/new": "1", "conf/b.json": "1", ".dockerignore": "*.md", "Dockerfile.dockerignore": "*.md", "tools/.gitattributes": "* text eol=crlf" })) {
    await changed(copies);
    assert.equal(await changed({ ...copies, [`.agents/ci/${file}`]: text }), true, file);
  }
  await changed(copies); git("update-index", "--chmod=+x", ".agents/ci/lock.yaml"); git("commit", "-qm", "x");
  assert.notEqual((await committedImage(source, git("rev-parse", "HEAD"), path))!.key, last, "a file made executable");
  git("reset", "-q", "--hard", "HEAD");

  // In doubt, its build is given the whole directory, and any file there counts.
  const doubt = ["COPY . /x", "COPY *.json /x/", "COPY $FILE /x/", "COPY ../ci/a /x/", "COPY missing /x/", "COPY link /x/", "COPY linked/a /x/", "ADD git@example.invalid:a/b.git /x/", "ADD https://example.invalid/a.git /x/",
    "RUN --mount=target=/src true", "RUN --mount=type=bind,target=/src true", "RUN --mount=type=cache,target=/c --mount=target=/src true", "RUN <<EOF\ntrue\nEOF", "COPY <<EOF /x/\n1\nEOF",
    "ONBUILD COPY a /x/", "COPYX a /x/", "COPY \"a b\" /x/", "COPY a"];
  for (const text of [...doubt.map(line => `FROM node:24\n${line}\n`), "# escape=`\nFROM node:24\n", "# syntax=example.invalid/own\nFROM node:24\n"]) {
    const files: Files = { [path]: text, ".agents/ci/a": "1", ".agents/ci/link": { link: "a" }, "real/a": "1", ".agents/ci/linked": { link: "../../real" } };
    await changed(files);
    assert.equal((await both())!.inputs, undefined, text);
    assert.equal(await changed({ ...files, ".agents/ci/other": "1" }), true, text);
  }

  // At the root, a context of everything holds .git: each commit is its own.
  const everything = { Dockerfile: "FROM a\nCOPY . /x\n" };
  await changed(everything, "Dockerfile"); assert.equal(await changed(everything, "Dockerfile"), true);
  const one = { Dockerfile: "FROM a\nCOPY lock /x\n", lock: "1" };
  await changed(one, "Dockerfile"); assert.equal(await changed({ ...one, other: "1" }, "Dockerfile"), false);

  commit({ "real/Dockerfile": "FROM a\n", ".agents/ci": { link: "../real" } });
  assert.equal(await committedImage(source, git("rev-parse", "HEAD"), path), undefined, "a linked directory");
  commit({ "real/Dockerfile": "FROM a\n", [path]: { link: "../../real/Dockerfile" } });
  assert.equal(await both(), undefined, "a linked Dockerfile");
  const deployed = () => deployedContent({ name: "x", dockerfile: join(root, path) });
  commit(copies); writeFileSync(join(root, ".agents/ci/untracked"), "x");
  assert.ok(await deployed(), "an uncommitted file its build doesn't get");
  writeFileSync(join(root, ".agents/ci/tools/untracked"), "x");
  assert.equal(await deployed(), undefined, "an uncommitted file its build gets");
});

test("a build is given what its image's name covers, and nothing else", async t => {
  const { root, commit } = repository(t);
  commit({ [path]: "FROM node:24\nCOPY tools/run.sh lock.yaml /x/\n", ".agents/ci/tools/run.sh": "1", ".agents/ci/tools/other": "1", ".agents/ci/lock.yaml": "1", ".agents/ci/ci.ts": "1", ".agents/ci/.dockerignore": "x" });
  const expected = [".dockerignore", "Dockerfile", "lock.yaml", "tools", "tools/run.sh"];
  const image = { name: "image-aaaaaaaaaaaa", dockerfile: join(root, path) }, content = await deployedContent(image);
  assert.ok(content?.inputs);
  const { context, dockerfile } = buildContext({ ...image, inputs: content.inputs }, root);
  assert.deepEqual([context, dockerfile], [".effect-ci-images/image-aaaaaaaaaaaa", "Dockerfile"]);
  assert.deepEqual(readdirSync(join(root, context), { recursive: true }).sort(), expected, "a deploy's");
  // A run's, by the command itself, with a docker that lists its context.
  const bin = join(root, "bin"), command = buildCommand({ image: image.name, path, inputs: content.inputs }).split("\n").slice(0, 2).join("\n");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), '#!/bin/sh\necho "$4 $5"; for last; do :; done; cd "$last" && find . -mindepth 1 | sed "s,^./,," | sort\n', { mode: 0o755 });
  const [file, ...listed] = execFileSync("sh", ["-c", command], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).trim().split("\n");
  assert.match(file!, /\/Dockerfile$/);
  assert.deepEqual(listed.sort(), expected);
});

test("only the step that asks for a CI.image runs in it: the checks before it run once, in the host's own image and its dependency image", async t => {
  const { repo, push, bakedRef, ownRef, is } = host(t);
  const { commit } = repo("app");
  const label = "image-0123456789ab";
  const project: Files = { ...main, ".agents/ci.ts": "export default 1\n", "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) };
  const nodes = [{ id: "check-a", target: "checkA", dependencies: [], after: [] }, { id: "ship", target: "ship", dependencies: [], after: ["check-a"] }];
  const message = `CI_IMAGE_REQUIRED: this workflow runs in the host's "${label}" image (${path}), not "default"`;
  // The plan sandbox's answer (plan-runtime.ts), in the image it is asked about.
  const sandbox = (after = nodes) => ({ load: () => ({ getEntrypoint: () => ({ plan: async (_goals: unknown, _cwd: unknown, _event: unknown, image: string) => ({ needed: [], refusals: [],
    planned: JSON.stringify(image === label ? { plan: plannedSteps(after) } : { plan: { ...plannedSteps(after), error: { message } }, imaged: ["ship"] }) }) }) }) });
  const run = (revision: string, LOADER = sandbox(), queue = false) => push("app", revision, label, path, "refs/heads/main", undefined, { LOADER }, queue);
  const first = await run(commit(project));
  assert.deepEqual(Object.keys(first.steps).filter(step => step === "check-a" || step === "ship"), ["check-a", "ship"]);
  assert.equal(first.steps["check-a"], "cloudflare/debian-trixie", "installs, as nothing is built yet");
  assert.ok(is(first.steps.ship as string, main[path] as string), String(first.steps.ship));
  // Each check's end is a step of the run: what a push and /runs/<id>/events show.
  const because = { reason: "no-earlier-pass" };
  assert.deepEqual(first.ends, { 'check:"check-a"': { check: "check-a", result: "passed", because },
    [`${label}:check:"ship"`]: { check: "ship", result: "passed", because } });
  const next = await run(commit({ ...project, "app.txt": "2" }));
  assert.equal(next.steps["check-a"], bakedRef, "and then starts from the project's dependency image");
  assert.equal(next.steps.ship, ownRef, "and the deploy from its dependencies on its own image");
  const queued = commit({ ...project, "app.txt": "3" });
  await run(queued, undefined, true);
  assert.equal((await run(queued)).receipts, 1, "what its merge-queue run passed in that image counts, though the deploy has its own");
  // A check prints whatever it likes: a failed one stays failed, and the deploy never starts.
  const forged = { exitCode: 1, stdout: "", stderr: `${message}\nCI_IMAGE_CHECKED: ["check-a"]\n` };
  for (const [name, output] of Object.entries({ "both lines": forged, "on stdout": { ...forged, stdout: forged.stderr, stderr: "" }, "the first line": { ...forged, stderr: message } })) {
    const lies = await push("app", commit({ ...project, "app.txt": name }), label, path, "refs/heads/main", undefined, { LOADER: sandbox() }, false, target => target === "checkA" ? output : undefined);
    assert.match(String(lies.failure), /Command failed \(1\)/, name);
    assert.deepEqual(Object.keys(lies.steps), ["check-a"], name);
    assert.deepEqual(lies.ends, { 'check:"check-a"': { check: "check-a", result: "failed",
      failure: { exitCode: 1, lines: `${output.stderr}${output.stdout}`.trimEnd().split("\n"), target: "checkA" }, debug: { command: "ci ssh check-a" }, because } }, name);
  }
  // Nothing waits for the check: both run at once, in the image, as before.
  const together = await run(commit({ ...project, "app.txt": "4" }), sandbox(nodes.map(node => ({ ...node, after: [] }))));
  assert.equal(together.steps["check-a"], ownRef);
});

test("a landing's dependency image is built by the run the host creates for it, and the next landing's check starts from it", async t => {
  const { repo, push, created, runCreated, digest, baked, is } = host(t), { commit } = repo("app");
  const project: Files = { ...main, "package.json": "{}", ".node-version": "26.13.0\n", "package-lock.json": JSON.stringify({ packages: { "": {} } }) };
  for (const [label, slot] of [[undefined, "app"], ["image-0123456789ab", `app#${path}`]] as const) {
    created.length = 0;
    await push("app", commit({ ...project, "app.txt": `${label} 1` }), label);
    const build = created.find(({ params }) => !!params.dependencyBuild.base === !!label)!;
    // Only its own run may record it.
    baked.clear();
    const { failure, commands } = await runCreated(build);
    assert.equal(failure, undefined, String(failure));
    assert.deepEqual(commands.map(command => command.match(/^docker (build|push) /m)?.[1]), ["build", "push"], "no plan, no check");
    const name = build.params.build.image;
    assert.equal(baked.get(slot)?.name, name);
    const next = await push("app", commit({ ...project, "app.txt": `${label} 2` }), label);
    assert.ok(next.image?.endsWith(digest(name)), String(next.image));
  }
});

// Just after a deploy, Cloudflare may run a new build with the previous version's code: 0.1.295's first image had the setup of 0.1.288.
test("a dependency image gets the setup of the host's version that named it, also when another version's code builds it", async t => {
  const { repo, push, created, runCreated } = host(t), { commit } = repo("app");
  await push("app", commit({ "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) }), undefined);
  const { id, params } = created[0]!, { dependencyBuild } = params, asked = "echo the setup of another version";
  assert.equal(dependencyBuild.setup, standaloneSetup(dependencyBuild.cliVersion));
  const { failure, commands } = await runCreated({ id, params: { ...params, dependencyBuild: { ...dependencyBuild, setup: asked } } });
  assert.equal(failure, undefined, String(failure));
  const build = commands.find(command => /^docker build /m.test(command))!;
  assert.ok(build.includes(`\n${asked}\n`), "what it was asked for");
  assert.ok(!build.includes(setupDone), "nothing of its own");
});

test("a host with dependency images off installs in every check, also when it has an image", async t => {
  const { repo, push, started, baked, bakedRef } = host(t), { commit } = repo("app");
  const project: Files = { "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) };
  const land = (n: number, environment = {}) => push("app", commit({ ...project, "app.txt": `${n}` }), undefined, path, "refs/heads/main", undefined, environment);
  const none = (await land(1, { EFFECT_CI_DEPENDENCY_IMAGES: "0" })).image;
  assert.deepEqual(started, [], "none is built");
  await land(2);
  assert.ok(baked.has("app"));
  assert.equal((await land(3)).image, bakedRef);
  assert.equal((await land(4, { EFFECT_CI_DEPENDENCY_IMAGES: "0" })).image, none);
});

test("a run that carries a build the host doesn't recognize fails, and starts nothing of the project's", async t => {
  const { repo, push, created, runCreated } = host(t), { commit } = repo("app");
  await push("app", commit({ "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) }), undefined);
  const { id, params } = created[0]!, name = params.build.image;
  const { build: _, ...unnamed } = params, { dependencyBuild: __, ...bare } = params;
  for (const [what, changed] of Object.entries({
    "a shorter name": { ...params, build: { image: name.slice(0, -1) } }, "a CI.image's name": { ...params, build: { image: "image-0123456789ab" } },
    "no name": { ...params, build: {} }, "no build": { ...unnamed }, "null": { ...params, build: null },
    "no dependencies": bare, "a CI.image's build, in a run of its own": { ...bare, build: { image: "image-0123456789ab" } },
  })) {
    const { failure, commands, started } = await runCreated({ id, params: changed });
    assert.match(String(failure), /doesn't recognize|run of its own/, what);
    assert.deepEqual([commands, started], [[], []], what);
  }
});

/** What `docker build --progress=plain` prints when a command in it fails. */
const buildOutput = `#9 [2/3] RUN <<'DEPENDENCIES_INSTALL'
#9 41.20 ERR_PNPM_NO_MATCHING_VERSION  No matching version found for left@9.9.9
#9 ERROR: process "/bin/sh -c <<'DEPENDENCIES_INSTALL'" did not complete successfully: exit code: 1
------
 > [2/3] RUN <<'DEPENDENCIES_INSTALL':
------
ERROR: failed to build: failed to solve: process "/bin/sh -c <<'DEPENDENCIES_INSTALL'" did not complete successfully: exit code: 1
`;

test("why a build failed is one line that says so, without a login or a character an environment can't hold", () => {
  const why = (...lines: ReadonlyArray<string>) => buildFailure(Error(`Command failed (1): docker build\n${lines.map(line => `#9 1.20 ${line}`).join("\n")}\nERROR: failed to build: exit code: 1`));
  assert.equal(why("npm error code E404", "npm error 404 Not Found - GET https://registry.example/left", "npm error 404", "npm error A complete log of this run can be found in: /x.log"), "npm error 404 Not Found - GET https://registry.example/left");
  assert.equal(why("  × resolve dependencies", "  ╰─▶ no version", "      matches left@9"), "no version matches left@9");
  assert.equal(why("  ╰─▶ no answer from https://bob:t0k", "      3n@h.example/a.tgz"), "no answer from https://…");
  assert.equal(why("Error: no https://bob:p@ss@h.example/@scope/a.tgz?token=t0k3n here"), "Error: no https://…@h.example/@scope/a.tgz?… here");
  assert.doesNotMatch(why(`Error: https://${"t0k3n".repeat(80)}@h.example/a.tgz`), /t0k3n/, "cut before its @");
  assert.equal(why("Error: bad \0byte\u0007"), "Error: bad byte");
});

test("a build that failed isn't one nobody used: the next landing with other dependencies still builds", async t => {
  const { repo, push, created, baked, runCreated } = host(t), { commit } = repo("app");
  let reason: string | undefined;
  t.mock.method(console, "info", (label: string, data?: { reason?: string }) => { if (label === "[dependencies]") reason = data?.reason; });
  const land = (n: number) => push("app", commit({ "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {}, [`node_modules/a${n}`]: {} } }) }), undefined);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T04:10:00Z") });
  const building = (run: string) => `the project has no image yet: it is being built since 04:10 UTC (${run}), and a small project's takes about 3 minutes`;
  for (let n = 1; n <= 4; n++) {
    await land(n);
    if (n === 1) assert.equal(reason, building(created[0]!.id));
    else assert.equal(reason, `${building(created[n - 1]!.id)}. The last build failed: ERR_PNPM_NO_MATCHING_VERSION  No matching version found for left@9.9.9 (run ${created[n - 2]!.id})`);
    assert.equal(created.length, n, `landing ${n} starts a build`);
    baked.clear();
    assert.ok((await runCreated(created[n - 1]!, true)).failure, "its run fails");
  }
  // These two are built, and no run starts from them.
  for (let n = 5; n <= 6; n++) await land(n);
  assert.equal(created.length, 6);
  await land(7);
  assert.equal(created.length, 6, "after two nobody used, none");
});

test("while an image is built, runs without one name its run and when it started; its machine isn't saved between build and push", async t => {
  const { repo, push, created, baked, runCreated } = host(t), { commit } = repo("app");
  const said: string[] = [];
  t.mock.method(console, "info", (label: string, data?: { reason?: string }) => { if (label === "[dependencies]") said.push(data?.reason ?? "its image"); });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T04:10:30Z") });
  const project: Files = { "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) };
  const branch = (n: number) => push("app", commit({ ...project, "app.txt": `${n}` }), undefined, path, "refs/heads/feature");
  await branch(1);
  await push("app", commit(project), undefined);
  baked.clear();
  t.mock.timers.setTime(Date.parse("2026-12-21T04:12:00Z"));
  await branch(2);
  const since = `the project has no image yet: it is being built since 04:10 UTC (${created[0]!.id}), and a small project's takes about 3 minutes`;
  assert.deepEqual(said.splice(0), ["the project has no image yet: one is built when a commit lands on the default branch", since, since]);
  assert.equal(installedBy(`dependencies: installing here: ${since}\n`).why, since, "a check's terminal shows all of it");

  // As on the platform, a plan has no checkout to read.
  const files = async (_: string, path: string) => path.endsWith("package.json") ? "{\"packageManager\":\"npm@11.0.0\"}" : undefined;
  const built = await runCreated(created[0]!, false, files);
  assert.equal(built.failure, undefined, String(built.failure));
  assert.ok(built.commands.findIndex(command => /docker build /.test(command)) < built.commands.findIndex(command => /docker push /.test(command)));
  assert.deepEqual(built.calls.filter(call => call.endsWith(" checkpoint")), []);
  await branch(3);
  assert.deepEqual(said.splice(0), ["its image"]);

  baked.clear();
  // A run that was lost never says it ended.
  t.mock.timers.setTime(Date.parse("2026-12-21T05:11:00Z"));
  await branch(4);
  assert.deepEqual(said, ["the project has no image yet: one is built when a commit lands on the default branch"]);
});

test("a landing after midnight UTC starts no second build of an image that is still being built", async t => {
  const { repo, push, started, running, baked } = host(t), { commit } = repo("app");
  const project: Files = { "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) };
  const land = (n: number) => push("app", commit({ ...project, "app.txt": `${n}` }), undefined);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T23:59:00Z") });
  await land(1);
  assert.equal(started.length, 1);
  assert.match(started[0]!, /-2026-12-21$/);
  baked.clear(); running.add(started[0]!);
  t.mock.timers.setTime(Date.parse("2026-12-22T00:01:00Z"));
  await land(2);
  assert.equal(started.length, 1, "the build from before midnight still runs");
  running.clear();
  await land(3);
  assert.match(started[1]!, /-2026-12-22$/, "it failed: one more try, a new day");
});

test("a run in a CI.image starts from its dependencies on that very image, and only landed commits build one", async t => {
  const { repo, push, is, ownRef, started, baked } = host(t);
  const { commit, source } = repo("app");
  const label = "image-0123456789ab", evil = "FROM node:24\nRUN echo evil\n", own = main[path] as string;
  const project: Files = { ...main, "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) };
  const builds = () => started.length, slot = `app#${path}`;
  assert.ok(is((await push("app", commit({ ...project, "app.txt": "branch" }), label, path, "refs/heads/feature")).image, own), "a branch installs in it");
  assert.equal(builds(), 0, "and builds nothing");
  assert.ok(is((await push("app", commit(project), label)).image, own), "the first landing installs in it");
  assert.ok(baked.has(slot), "and starts the build");
  assert.equal((await push("app", commit({ ...project, "app.txt": "2" }), label)).image, ownRef, "the next starts from it");
  assert.equal((await push("app", commit({ ...project, "app.txt": "3" }), label, path, "refs/heads/feature")).image, ownRef, "a branch's run too");
  const before = builds();
  assert.ok(is((await push("app", commit({ ...project, [path]: evil }), label, path, "refs/heads/evil")).image, evil), "same label, path and lockfile, another Dockerfile");
  assert.equal(builds(), before);
  // A changed Dockerfile that landed: its own image first, then one with the dependencies on top of it.
  const changed = baked.get(slot)!.name;
  assert.ok(is((await push("app", commit({ ...project, [path]: evil }), label)).image, evil));
  assert.notEqual(baked.get(slot)!.name, changed);
  assert.equal((await push("app", commit({ ...project, [path]: evil, "app.txt": "3" }), label)).image, ownRef);
  // A build that failed is no image: checks install in the project's own, as before.
  baked.delete(slot);
  source.readTree = async () => null;
  const count = builds();
  assert.ok(is((await push("app", commit(project), label)).image, own), "the host can't read its content");
  assert.equal(builds(), count, "nothing is built that no run could use");
});

test("a Dockerfile that copies the app's source, changed by every landing, starts two builds and no more until a landing keeps it", async t => {
  const { repo, push, started, ownRef } = host(t), { commit } = repo("app");
  const file = "apps/web/Dockerfile", project: Files = { [file]: "FROM node:24\nCOPY . /app\n", "package.json": "{}", "package-lock.json": JSON.stringify({ packages: { "": {} } }) };
  const land = (app: string, other = "") => push("app", commit({ ...project, "apps/web/a.ts": app, other }), "image-0123456789ab", file);
  for (let n = 1; n <= 5; n++) await land(`${n}`);
  // One more is for the host's own image, which every run starts in.
  assert.equal(started.length, 3);
  await land("5", "changed");
  assert.equal(started.length, 4);
  assert.equal((await land("5", "again")).image, ownRef, "used, so the next change is built at once");
  await land("6");
  assert.equal(started.length, 5);
});

test("a step's pass is reused only in the image it passed in: its CI.image, its dependency image or the host's own", async t => {
  const { repo, push } = host(t);
  const { commit } = repo("app");
  const label = "image-0123456789ab", branch = "refs/heads/feature";
  const node24: Files = { [path]: "FROM node:24\n", "app.txt": "1" };
  // Its records, by which a later commit of the branch reuses it, name the image's content.
  const first = await push("app", commit(node24), label, path, branch);
  assert.equal((await push("app", commit({ ...node24, "app.txt": "2" }), label, path, branch)).record, first.record, "the same image");
  const node26 = commit({ ...node24, [path]: "FROM node:26\n", "other/Dockerfile": "FROM node:24\n" });
  const changed = await push("app", node26, label, path, branch);
  assert.notEqual(changed.record, first.record, "FROM node:26: nothing that passed in node:24 counts");
  // Built again from the same Dockerfile, by a host deploy this time.
  const content = await deployedContent({ name: "x", dockerfile: join(repo("app").root, path) }), deployed = `image-aaaaaaaaaaaa=${content!.key}`;
  const rebuilt = await push("app", node26, label, path, branch, deployed);
  assert.deepEqual([rebuilt.image, rebuilt.record], ["image-aaaaaaaaaaaa", changed.record], "the same Dockerfile, built again");

  // Its receipts, by which main reuses what the commit's merge-queue run passed, count in that image only.
  /** The receipts main's run of a new commit gets, after its merge-queue run: each in its own image. */
  const landed = async (queued: Parameters<typeof push> extends [any, any, ...infer Rest] ? Partial<Rest> : never, main: typeof queued) => {
    const revision = commit({ [path]: "FROM node:26\n", "other/Dockerfile": "FROM node:24\n", "app.txt": `${++commits}` });
    const [label, file = path, , images, environment = {}] = queued;
    await push("app", revision, label, file, undefined, images, environment, true);
    const [mainLabel, mainFile = path, , mainImages, mainEnvironment = {}] = main;
    return (await push("app", revision, mainLabel, mainFile, "refs/heads/main", mainImages, mainEnvironment)).receipts;
  };
  let commits = 10;
  assert.equal(await landed([label], [label]), 1, "the same CI.image");
  assert.equal(await landed([label], [label, path, undefined, deployed]), 1, "the same Dockerfile, built again");
  assert.equal(await landed([label, "other/Dockerfile"], [label]), 0, "another Dockerfile under the same name");
  assert.equal(await landed([label], [undefined]), 0, "the host's default image, not the CI.image");
  assert.equal(await landed([undefined], [undefined]), 1, "the default image");
  assert.equal(await landed([undefined], [undefined, path, undefined, undefined, { EFFECT_CI_CLI_VERSION: "1.2.4" }]), 0, "a host update");
  // An image the host can't tell is this run's alone.
  const unknown = { EFFECT_CI_WORKSPACE_IMAGE: "workspace" };
  assert.equal(await landed([undefined, path, undefined, undefined, unknown], [undefined, path, undefined, undefined, unknown]), 0);
  // A branch never supplies main: not a later commit, and not the very same one.
  await push("app", node26, label, path, branch);
  assert.equal((await push("app", node26, label)).receipts, 0, "a branch's pass");
});

for (const imaged of [false, true]) test(`nothing after a deploy that a newer commit replaced runs for the older one${imaged ? ", in a CI.image of its own either" : ""}, and the commit shows as replaced`, async t => {
  const { repo, push, landings, ran, branches } = host(t), { commit } = repo("app");
  const label = "image-0123456789ab";
  const nodes = [{ id: "ship", target: "ship", dependencies: [], after: [], secrets: ["TOKEN"] }, { id: "publish", target: "publish", dependencies: [], after: ["ship"] }, { id: "announce", target: "announce", dependencies: [], after: ["ship", "publish"] }];
  const message = `CI_IMAGE_REQUIRED: this workflow runs in the host's "${label}" image (${path}), not "default"`;
  const LOADER = { load: () => ({ getEntrypoint: () => ({ plan: async (_goals: unknown, _cwd: unknown, _event: unknown, image: string) => ({ needed: [], refusals: [],
    planned: JSON.stringify(!imaged || image === label ? { plan: plannedSteps(nodes) } : { plan: { ...plannedSteps(nodes), error: { message } }, imaged: ["publish"] }) }) }) }) };
  const start = (revision: string) => push("app", revision, imaged ? label : undefined, path, "refs/heads/main", undefined, { LOADER, EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: "x", hosts: ["api.example.com"] }) }, false, undefined, true);
  const files = { ...main, ".agents/ci.ts": "export default 1\n" }, older = commit(files), newer = commit({ ...files, "app.txt": "2" });
  landings.push(newer, older);
  await start(newer);
  const steps = ["ship", "publish", "announce"], all = steps.map(step => `${step}@${newer}`);
  assert.deepEqual(ran, all);
  // Once the deploy was left to the newer commit, the host needs no more answers to say so.
  for (const branch of branches.values()) {
    const replaced = branch.replaced.bind(branch);
    let asked = 0;
    branch.replaced = async run => { if (asked++) throw Error("Network connection lost."); return replaced(run); };
  }
  const { output } = await start(older);
  assert.deepEqual(ran, all, "the older commit ran nothing");
  const checks = commitChecks("run", { status: "complete", output });
  assert.deepEqual([checks.status, checks.replacedBy?.commit], ["replaced", newer]);
  for (const step of steps) assert.equal(checks.checks.find(({ name }) => name === step)?.status, "replaced", step);
});
