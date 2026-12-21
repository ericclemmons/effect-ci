// The Git compatibility matrix: real `git` commands against a Git server, each
// checked against what a plain Git server does. The same cases run locally (plain
// http-backend, and the host over storage that answers like Artifacts:
// git-compat.test.ts) and live (Artifacts itself, and a deployed host:
// scripts/git-compat-live.ts). Where the host differs on purpose (protected main),
// the case says so.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Target {
  readonly name: string;
  /** The repository's URL. */
  readonly remote: string;
  /** Where main is set up for the main cases, behind the host's back (the storage itself). */
  readonly seed: string;
  /** `git -c` settings for every command against `remote` (sign-in). */
  readonly config?: ReadonlyArray<string>;
  readonly seedConfig?: ReadonlyArray<string>;
  /** The effect-ci host, whose main is protected. `green`: its runs pass unless a file says "broken"; `any`: a run may fail. */
  readonly host?: "green" | "any";
}

export interface Result { readonly target: string; readonly case: string; readonly ok: boolean; readonly ms: number; readonly detail: string }

interface Run { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly output: string }

export interface MatrixOptions {
  /** The git binary (default `git` on PATH). */
  readonly git?: string;
  /** Run only the cases whose name matches. */
  readonly only?: RegExp;
  /** Run only the cases this picks (with `only`, those both pick). */
  readonly select?: (entry: Case, index: number) => boolean;
  /** A target of its own for each case, so cases can run at once against a server that races on one repository. */
  readonly perCase?: (slug: string) => Target;
  /** Cases at once (main cases always run one at a time, last). */
  readonly concurrency?: number;
  /** Longest a git command may take (ms). */
  readonly timeoutMs?: number;
  readonly onResult?: (result: Result) => void;
}

const MB = 1024 * 1024;

class Mismatch extends Error {}
function expect(condition: unknown, message: string, run?: Run): void {
  if (!condition) throw new Mismatch(`${message}${run ? `\n  exit ${run.status}\n${run.output.trim().split("\n").slice(-12).map(line => `  | ${line}`).join("\n")}` : ""}`);
}

interface Context {
  readonly target: Target;
  /** A ref name of this case's own. */
  readonly ref: (name: string, kind?: string) => string;
  readonly git: (args: ReadonlyArray<string>, options?: { cwd?: string; config?: ReadonlyArray<string>; remote?: "seed" }) => Promise<Run>;
  /** A new local repository with one commit. */
  readonly repo: () => Promise<string>;
  readonly commit: (cwd: string, message: string, options?: { bytes?: number; orphan?: boolean }) => Promise<string>;
  readonly local: (cwd: string, ...args: string[]) => Promise<string>;
  /** The server's refs (ls-remote, through `remote`). */
  readonly refs: () => Promise<Map<string, string>>;
  readonly dir: string;
}

interface Case {
  readonly name: string;
  /** Touches main: runs alone, after the others. */
  readonly main?: boolean;
  readonly run: (context: Context) => Promise<void>;
}

const ok = (run: Run, what: string): void => expect(run.status === 0, `${what}: expected success`, run);
/** Git's own protocol errors: what a pusher must never see. */
const brokenProtocol = /bad band|protocol error|unexpected (flush|disconnect)|the remote end hung up|RPC failed|fatal: (?!.*failed to push)/i;
const clean = (run: Run, what: string): void => expect(!brokenProtocol.test(run.output), `${what}: protocol error`, run);

// What a push does to the server's refs is the result; the exit status and Git's own
// summary must agree with it.
const pushCases: Case[] = [
  { name: "push new branch", run: async c => {
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const run = await c.git(["push", "REMOTE", `HEAD:${c.ref("new")}`], { cwd: dir });
    ok(run, "push"); clean(run, "push");
    expect(run.output.includes("[new branch]"), "git reports a new branch", run);
    expect((await c.refs()).get(c.ref("new")) === sha, "branch at the pushed commit");
  } },
  { name: "push fast-forward", run: async c => {
    const dir = await c.repo();
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("ff")}`], { cwd: dir }), "first push");
    const sha = await c.commit(dir, "second");
    const run = await c.git(["push", "REMOTE", `HEAD:${c.ref("ff")}`], { cwd: dir });
    ok(run, "fast-forward"); clean(run, "fast-forward");
    expect((await c.refs()).get(c.ref("ff")) === sha, "branch moved");
  } },
  { name: "push --force (rewrite)", run: async c => {
    const dir = await c.repo();
    await c.commit(dir, "second");
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("force")}`], { cwd: dir }), "first push");
    await c.local(dir, "reset", "--quiet", "--hard", "HEAD~1");
    const sha = await c.commit(dir, "rewritten");
    const run = await c.git(["push", "--force", "REMOTE", `HEAD:${c.ref("force")}`], { cwd: dir });
    ok(run, "force push"); clean(run, "force push");
    expect(run.output.includes("(forced update)"), "git reports a forced update", run);
    expect((await c.refs()).get(c.ref("force")) === sha, "branch rewritten");
  } },
  { name: "push non-fast-forward is rejected", run: async c => {
    const dir = await c.repo();
    await c.commit(dir, "second");
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("nonff")}`], { cwd: dir }), "first push");
    const before = (await c.refs()).get(c.ref("nonff"));
    await c.local(dir, "reset", "--quiet", "--hard", "HEAD~1");
    await c.commit(dir, "diverged");
    const run = await c.git(["push", "REMOTE", `HEAD:${c.ref("nonff")}`], { cwd: dir });
    expect(run.status !== 0 && /\[rejected\].*\((non-fast-forward|fetch first)\)/.test(run.output), "rejected as non-fast-forward", run);
    expect((await c.refs()).get(c.ref("nonff")) === before, "branch unchanged");
  } },
  { name: "push --force-with-lease (stale lease rejected)", run: async c => {
    const dir = await c.repo();
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("lease")}`], { cwd: dir }), "first push");
    const before = await c.local(dir, "rev-parse", "HEAD");
    await c.commit(dir, "second");
    const run = await c.git(["push", `--force-with-lease=${c.ref("lease")}:${"1".repeat(40)}`, "REMOTE", `HEAD:${c.ref("lease")}`], { cwd: dir });
    expect(run.status !== 0 && /stale info/.test(run.output), "rejected: stale info", run);
    expect((await c.refs()).get(c.ref("lease")) === before, "branch unchanged");
  } },
  ...(["--quiet", "-v", "--progress", "--no-progress"] as const).map((flag): Case => ({ name: `push ${flag}`, run: async c => {
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const run = await c.git(["push", flag, "REMOTE", `HEAD:${c.ref(flag.replace(/^-+/, ""))}`], { cwd: dir });
    ok(run, `push ${flag}`); clean(run, `push ${flag}`);
    expect((await c.refs()).get(c.ref(flag.replace(/^-+/, ""))) === sha, "branch at the pushed commit");
  } })),
  { name: "push --porcelain", run: async c => {
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const run = await c.git(["push", "--porcelain", "REMOTE", `HEAD:${c.ref("porcelain")}`], { cwd: dir });
    ok(run, "porcelain push");
    expect(run.stdout.includes(`*\tHEAD:${c.ref("porcelain")}\t[new branch]`) && /^Done$/m.test(run.stdout), "porcelain lines", run);
    expect((await c.refs()).get(c.ref("porcelain")) === sha, "branch at the pushed commit");
  } },
  { name: "push --dry-run", run: async c => {
    const dir = await c.repo();
    const run = await c.git(["push", "--dry-run", "REMOTE", `HEAD:${c.ref("dry")}`], { cwd: dir });
    ok(run, "dry run");
    expect(!(await c.refs()).has(c.ref("dry")), "nothing pushed");
  } },
  { name: "push --atomic (two branches)", run: async c => {
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const run = await c.git(["push", "--atomic", "REMOTE", `HEAD:${c.ref("atomic-a")}`, `HEAD:${c.ref("atomic-b")}`], { cwd: dir });
    ok(run, "atomic push"); clean(run, "atomic push");
    const refs = await c.refs();
    expect(refs.get(c.ref("atomic-a")) === sha && refs.get(c.ref("atomic-b")) === sha, "both branches");
  } },
  { name: "push -o (push options)", run: async c => {
    // A server that does not advertise push-options: Git refuses before sending; one that does: the push lands.
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const run = await c.git(["push", "-o", "ci.skip", "-o", "note=hello", "REMOTE", `HEAD:${c.ref("options")}`], { cwd: dir });
    const pushed = (await c.refs()).get(c.ref("options"));
    if (run.status === 0) expect(pushed === sha, "landed with options", run);
    else expect(/does not support push options/.test(run.output) && pushed === undefined, "refused for want of push-options", run);
  } },
  { name: "push delete ref", run: async c => {
    const dir = await c.repo();
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("delete")}`], { cwd: dir }), "push");
    const run = await c.git(["push", "REMOTE", `:${c.ref("delete")}`], { cwd: dir });
    ok(run, "delete"); clean(run, "delete");
    expect(run.output.includes("[deleted]"), "git reports the deletion", run);
    expect(!(await c.refs()).has(c.ref("delete")), "ref gone");
  } },
  { name: "push multiple refspecs (create, update, delete)", run: async c => {
    const dir = await c.repo();
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("multi-update")}`, `HEAD:${c.ref("multi-delete")}`], { cwd: dir }), "setup");
    const sha = await c.commit(dir, "second");
    const run = await c.git(["push", "REMOTE", `HEAD:${c.ref("multi-new")}`, `HEAD:${c.ref("multi-update")}`, `:${c.ref("multi-delete")}`], { cwd: dir });
    ok(run, "multi push"); clean(run, "multi push");
    const refs = await c.refs();
    expect(refs.get(c.ref("multi-new")) === sha && refs.get(c.ref("multi-update")) === sha && !refs.has(c.ref("multi-delete")), "all three applied");
  } },
  { name: "push tags (lightweight + annotated, --follow-tags)", run: async c => {
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const light = c.ref("light", "tags"), annotated = c.ref("annotated", "tags");
    await c.local(dir, "tag", light.slice(10));
    await c.local(dir, "tag", "-a", "-m", "release", annotated.slice(10));
    const run = await c.git(["push", "REMOTE", light, annotated], { cwd: dir });
    ok(run, "tag push"); clean(run, "tag push");
    const refs = await c.refs();
    expect(refs.get(light) === sha, "lightweight tag at the commit");
    expect(refs.get(`${annotated}^{}`) === sha && refs.get(annotated) !== sha, "annotated tag object, peeled to the commit");
    const follow = c.ref("follow", "tags");
    await c.commit(dir, "tagged");
    await c.local(dir, "tag", "-a", "-m", "follow", follow.slice(10));
    ok(await c.git(["push", "--follow-tags", "REMOTE", `HEAD:${c.ref("follow")}`], { cwd: dir }), "--follow-tags");
    expect((await c.refs()).has(follow), "--follow-tags pushed the annotated tag");
  } },
  { name: "push refs/effect-ci/* (not a branch)", run: async c => {
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const run = await c.git(["push", "--force", "REMOTE", `HEAD:${c.ref("docs", "effect-ci")}`], { cwd: dir });
    ok(run, "push"); clean(run, "push");
    expect((await c.refs()).get(c.ref("docs", "effect-ci")) === sha, "ref at the pushed commit");
  } },
  { name: "push parentless commit over a ref (--force --quiet)", run: async c => {
    // The docs workflow: an orphan commit force-pushed over the last one.
    const dir = await c.repo();
    ok(await c.git(["push", "--force", "--quiet", "REMOTE", `HEAD:${c.ref("orphan", "effect-ci")}`], { cwd: dir }), "first push");
    const sha = await c.commit(dir, "orphan", { orphan: true });
    const run = await c.git(["push", "--force", "--quiet", "REMOTE", `HEAD:${c.ref("orphan", "effect-ci")}`], { cwd: dir });
    ok(run, "orphan push"); clean(run, "orphan push");
    expect((await c.refs()).get(c.ref("orphan", "effect-ci")) === sha, "ref at the orphan commit");
  } },
  { name: "push from a shallow clone (--depth 1)", run: async c => {
    // CI checkouts are shallow: the push opens with `shallow` lines (#567).
    const dir = await c.repo();
    await c.commit(dir, "second");
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("shallow-base")}`], { cwd: dir }), "publish");
    const clone = join(c.dir, "shallow-clone");
    ok(await c.git(["clone", "--depth", "1", "--branch", c.ref("shallow-base").slice(11), "REMOTE", clone]), "shallow clone");
    const sha = await c.commit(clone, "from shallow");
    const run = await c.git(["push", "REMOTE", `HEAD:${c.ref("shallow")}`], { cwd: clone });
    ok(run, "push from shallow"); clean(run, "push from shallow");
    expect((await c.refs()).get(c.ref("shallow")) === sha, "branch at the pushed commit");
  } },
  { name: "push protocol.version=0", run: async c => {
    const dir = await c.repo(); const sha = await c.local(dir, "rev-parse", "HEAD");
    const run = await c.git(["push", "REMOTE", `HEAD:${c.ref("v0")}`], { cwd: dir, config: ["protocol.version=0"] });
    ok(run, "push"); clean(run, "push");
    expect((await c.refs()).get(c.ref("v0")) === sha, "branch at the pushed commit");
  } },
  // Larger than http.postBuffer (1 MB): Git probes with an empty request, then sends the pack chunked.
  ...([
    { name: "push 16 MB (probe + chunked)", flags: [], config: [], kind: "heads" },
    { name: "push 16 MB --quiet --force to refs/effect-ci/* (docs)", flags: ["--quiet", "--force"], config: [], kind: "effect-ci" },
    { name: "push 16 MB -c http.postBuffer=64M (one request)", flags: [], config: ["http.postBuffer=67108864"], kind: "heads" },
    { name: "push 16 MB -c http.postBuffer=64K", flags: ["--progress"], config: ["http.postBuffer=65536"], kind: "heads" },
  ]).map(({ name, flags, config, kind }): Case => ({ name, run: async c => {
    const dir = await c.repo();
    const sha = await c.commit(dir, "large", { bytes: 16 * MB });
    const ref = c.ref("large", kind);
    const run = await c.git(["push", ...flags, "REMOTE", `HEAD:${ref}`], { cwd: dir, config });
    ok(run, "large push"); clean(run, "large push");
    expect((await c.refs()).get(ref) === sha, "ref at the pushed commit");
  } })),
];

const seedMain = async (c: Context) => {
  const dir = await c.repo();
  ok(await c.git(["push", "--force", "SEED", "HEAD:refs/heads/main"], { cwd: dir, remote: "seed" }), "seed main");
  if (c.target.host === "any") {
    // A live host takes back a main moved behind its back, a moment later: wait until
    // main holds still, then build on whatever it is.
    let main: string | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      const now = (await c.refs()).get("refs/heads/main");
      if (now && now === main) break;
      main = now;
    }
    ok(await c.git(["fetch", "REMOTE", "refs/heads/main"], { cwd: dir }), "fetch main");
    await c.local(dir, "reset", "--quiet", "--hard", "FETCH_HEAD");
  }
  return { dir, base: await c.local(dir, "rev-parse", "HEAD") };
};

const mainCases: Case[] = [
  { name: "push main (protected: lands only when its run passed)", main: true, run: async c => {
    const { dir } = await seedMain(c);
    const sha = await c.commit(dir, "main change");
    const run = await c.git(["push", "REMOTE", "HEAD:refs/heads/main"], { cwd: dir });
    clean(run, "push main");
    const main = (await c.refs()).get("refs/heads/main");
    if (c.target.host === "any" && run.status !== 0)
      expect(/! \[remote rejected\] HEAD -> main \(.+\)/.test(run.output) && main !== sha, "refused with its reason, main unchanged", run);
    else { ok(run, "push main"); expect(main === sha, "main at the pushed commit"); }
  } },
  { name: "push main, run fails (protected: refused with the reason)", main: true, run: async c => {
    const { dir, base } = await seedMain(c);
    const sha = await c.commit(dir, "broken");
    const run = await c.git(["push", "REMOTE", "HEAD:refs/heads/main"], { cwd: dir });
    clean(run, "push main");
    const main = (await c.refs()).get("refs/heads/main");
    if (c.target.host === "green") {
      expect(run.status !== 0 && /! \[remote rejected\] HEAD -> main \(checks failed/.test(run.output), "refused: checks failed", run);
      expect(main === base, "main unchanged");
    } else if (!c.target.host) { ok(run, "push main"); expect(main === sha, "main at the pushed commit"); }
  } },
  { name: "push --force main, not a fast-forward", main: true, run: async c => {
    const { dir, base } = await seedMain(c);
    const sha = await c.commit(dir, "rewrite", { orphan: true });
    const run = await c.git(["push", "--force", "REMOTE", "HEAD:refs/heads/main"], { cwd: dir });
    clean(run, "push --force main");
    const main = (await c.refs()).get("refs/heads/main");
    if (c.target.host) {
      expect(run.status !== 0 && /! \[remote rejected\] HEAD -> main \(not a fast-forward of main\)/.test(run.output), "refused: not a fast-forward", run);
      expect(main === base, "main unchanged");
    } else { ok(run, "force push main"); expect(main === sha, "main rewritten"); }
  } },
  { name: "push delete main", main: true, run: async c => {
    const { dir, base } = await seedMain(c);
    const run = await c.git(["push", "REMOTE", ":refs/heads/main"], { cwd: dir });
    clean(run, "delete main");
    const main = (await c.refs()).get("refs/heads/main");
    if (c.target.host) {
      expect(run.status !== 0 && /! \[remote rejected\] main \(main is protected: it cannot be deleted\)/.test(run.output), "refused: protected", run);
      // Live, the host may still be taking back the seed: main exists, wherever it is.
      expect(c.target.host === "any" ? main !== undefined : main === base, "main still there");
    } else expect(run.status === 0 ? main === undefined : main === base, "deleted, or refused and kept", run);
  } },
  { name: "push --atomic main + branch (all or nothing)", main: true, run: async c => {
    const { dir, base } = await seedMain(c);
    const sha = await c.commit(dir, c.target.host === "green" ? "broken" : "atomic");
    const run = await c.git(["push", "--atomic", "REMOTE", "HEAD:refs/heads/main", `HEAD:${c.ref("atomic-main")}`], { cwd: dir });
    clean(run, "atomic push");
    const refs = await c.refs();
    const [main, branch] = [refs.get("refs/heads/main"), refs.get(c.ref("atomic-main"))];
    if (run.status === 0) expect(main === sha && branch === sha, "both moved", run);
    else expect(main === base && branch === undefined, "neither moved", run);
    if (c.target.host === "green") expect(run.status !== 0, "the broken commit is refused", run);
  } },
];

// Fetching: every way Git reads, over protocol v0 and v2.
const fetchCases: Case[] = (["0", "2"] as const).flatMap(version => {
  const config = [`protocol.version=${version}`];
  const published = async (c: Context) => {
    const dir = await c.repo();
    await c.commit(dir, "second");
    const sha = await c.commit(dir, "third");
    ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("fetch")}`], { cwd: dir }), "publish");
    return { dir, sha };
  };
  const clone = async (c: Context, flags: string[]) => {
    const target = mkdtempSync(join(c.dir, "clone-"));
    rmSync(target, { recursive: true });
    const run = await c.git(["clone", ...flags, "--branch", c.ref("fetch").slice(11), "REMOTE", target], { config });
    return { target, run };
  };
  return [
    { name: `ls-remote v${version}`, run: async c => {
      const { sha } = await published(c);
      const run = await c.git(["ls-remote", "REMOTE", c.ref("fetch")], { config });
      ok(run, "ls-remote");
      expect(run.stdout.trim() === `${sha}\t${c.ref("fetch")}`, "the ref", run);
    } },
    { name: `clone v${version}`, run: async c => {
      const { sha } = await published(c);
      const { target, run } = await clone(c, []);
      ok(run, "clone"); clean(run, "clone");
      expect(await c.local(target, "rev-parse", "HEAD") === sha && (await c.local(target, "rev-list", "--count", "HEAD")) === "3", "full history");
    } },
    { name: `clone --depth 1 v${version}`, run: async c => {
      const { sha } = await published(c);
      const { target, run } = await clone(c, ["--depth", "1"]);
      ok(run, "shallow clone"); clean(run, "shallow clone");
      expect(await c.local(target, "rev-parse", "HEAD") === sha && (await c.local(target, "rev-list", "--count", "HEAD")) === "1", "one commit");
      const deepen = await c.git(["fetch", "--deepen", "1", "origin"], { cwd: target, config });
      ok(deepen, "fetch --deepen");
      expect((await c.local(target, "rev-list", "--count", "HEAD")) === "2", "deepened by one");
    } },
    { name: `clone --filter=blob:none v${version}`, run: async c => {
      const { sha } = await published(c);
      const { target, run } = await clone(c, ["--filter=blob:none"]);
      ok(run, "partial clone"); clean(run, "partial clone");
      expect(await c.local(target, "rev-parse", "HEAD") === sha, "checked out");
      // Old blobs come on demand, through the same remote.
      ok(await c.git(["log", "-p", "--format=%s"], { cwd: target, config }), "lazy fetch of old blobs");
    } },
    { name: `fetch new commits v${version}`, run: async c => {
      const { dir, sha } = await published(c);
      const { target, run } = await clone(c, []);
      ok(run, "clone");
      for (let n = 0; n < 3; n++) await c.commit(dir, `more ${n}`);
      const next = await c.local(dir, "rev-parse", "HEAD");
      ok(await c.git(["push", "REMOTE", `HEAD:${c.ref("fetch")}`], { cwd: dir }), "publish more");
      const fetched = await c.git(["fetch", "origin"], { cwd: target, config });
      ok(fetched, "fetch"); clean(fetched, "fetch");
      expect(await c.local(target, "rev-parse", `origin/${c.ref("fetch").slice(11)}`) === next && sha !== next, "fetched the new commits");
    } },
    { name: `fetch one sha v${version}`, run: async c => {
      const { dir } = await published(c);
      const sha = await c.local(dir, "rev-parse", "HEAD~1");
      const target = mkdtempSync(join(c.dir, "sha-"));
      await c.local(target, "init", "--quiet");
      const run = await c.git(["fetch", "--depth", "1", "REMOTE", sha], { cwd: target, config });
      ok(run, "fetch by sha"); clean(run, "fetch by sha");
      expect(await c.local(target, "rev-parse", "FETCH_HEAD") === sha, "FETCH_HEAD is the sha");
    } },
  ];
});

export const cases: ReadonlyArray<Case> = [...pushCases, ...fetchCases, ...mainCases];

/** Run the matrix against one target. */
export const runMatrix = async (target: Target, options: MatrixOptions = {}): Promise<Result[]> => {
  const dir = mkdtempSync(join(tmpdir(), "effect-ci-git-compat-"));
  const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
  const gitBin = options.git ?? "git";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    GIT_AUTHOR_NAME: "compat", GIT_AUTHOR_EMAIL: "compat@example.invalid", GIT_COMMITTER_NAME: "compat", GIT_COMMITTER_EMAIL: "compat@example.invalid" };
  writeFileSync(join(dir, "gitconfig"), "[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[advice]\n\tdetachedHead = false\n");
  const spawnGit = (args: ReadonlyArray<string>, cwd: string) => new Promise<Run>(resolve => {
    const child = spawn(gitBin, args, { cwd, env });
    let stdout = "", stderr = "", output = "";
    child.stdout.on("data", chunk => { stdout += chunk; output += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; output += chunk; });
    const timer = setTimeout(() => { output += `\n[timed out after ${timeoutMs} ms]`; child.kill("SIGKILL"); }, timeoutMs);
    child.on("close", status => { clearTimeout(timer); resolve({ status, stdout, stderr, output }); });
  });
  const local = async (cwd: string, ...args: string[]) => {
    const run = await spawnGit(args, cwd);
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.output}`);
    return run.stdout.trim();
  };
  const context = (name: string, caseDir: string, target: Target): Context => {
    const slug = name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 40);
    let repos = 0;
    const self: Context = {
      target, dir: caseDir,
      ref: (ref, kind = "heads") => `refs/${kind}/compat-${runId}-${slug}-${ref}`,
      git: (args, { cwd = caseDir, config = [], remote }: { cwd?: string; config?: ReadonlyArray<string>; remote?: "seed" } = {}) => {
        const auth = remote === "seed" ? target.seedConfig ?? [] : target.config ?? [];
        // Settings for a remote by URL, so `origin` in a clone signs in too.
        const scoped = auth.map(setting => setting.replace(/^http\./, `http.${remote === "seed" ? target.seed : target.remote}.`));
        return spawnGit([...[...scoped, ...config].flatMap(setting => ["-c", setting]),
          ...args.map(arg => arg === "REMOTE" ? target.remote : arg === "SEED" ? target.seed : arg)], cwd);
      },
      repo: async () => {
        const repo = join(caseDir, `repo-${repos++}`);
        await local(caseDir, "init", "--quiet", "-b", "main", repo);
        await self.commit(repo, "first");
        return repo;
      },
      commit: async (cwd, message, { bytes, orphan }: { bytes?: number; orphan?: boolean } = {}) => {
        if (orphan) await local(cwd, "checkout", "--quiet", "--orphan", `orphan-${Date.now()}`);
        writeFileSync(join(cwd, "file.txt"), `${message}\n${randomUUID()}\n`);
        if (bytes) writeFileSync(join(cwd, "large.bin"), randomBytes(bytes));
        await local(cwd, "add", "-A");
        await local(cwd, "commit", "--quiet", "-m", message);
        return local(cwd, "rev-parse", "HEAD");
      },
      local,
      refs: async () => {
        const run = await self.git(["ls-remote", "REMOTE"]);
        if (run.status !== 0) throw new Mismatch(`ls-remote failed:\n${run.output}`);
        return new Map(run.stdout.trim().split("\n").filter(Boolean).map(line => line.split("\t").reverse() as [string, string]));
      },
    };
    return self;
  };
  const selected = cases.filter((entry, index) => (!options.only || options.only.test(entry.name)) && (!options.select || options.select(entry, index)));
  const results: Result[] = [];
  const runCase = async (entry: Case) => {
    const caseDir = mkdtempSync(join(dir, "case-"));
    const started = Date.now();
    let result: Result;
    try {
      const slug = entry.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 40);
      await entry.run(context(entry.name, caseDir, options.perCase?.(slug) ?? target));
      result = { target: target.name, case: entry.name, ok: true, ms: Date.now() - started, detail: "" };
    } catch (error) {
      result = { target: target.name, case: entry.name, ok: false, ms: Date.now() - started,
        detail: error instanceof Mismatch ? error.message : String((error as Error).stack ?? error) };
    }
    rmSync(caseDir, { recursive: true, force: true });
    results.push(result);
    options.onResult?.(result);
  };
  const queue = selected.filter(entry => !entry.main);
  try {
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 1) }, async () => {
      for (let entry = queue.shift(); entry; entry = queue.shift()) await runCase(entry);
    }));
    for (const entry of selected.filter(entry => entry.main)) await runCase(entry);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return selected.map(entry => results.find(result => result.case === entry.name)!);
};

/** A markdown table: one row per case, one column per target. */
export const matrixTable = (columns: ReadonlyArray<{ readonly title: string; readonly results: ReadonlyArray<Result> }>) => {
  const names = [...new Set(columns.flatMap(column => column.results.map(result => result.case)))];
  const cell = (results: ReadonlyArray<Result>, name: string) => {
    const result = results.find(entry => entry.case === name);
    return !result ? "–" : result.ok ? "✅" : "❌";
  };
  return [`| command | ${columns.map(column => column.title).join(" | ")} |`, `|---|${columns.map(() => "---").join("|")}|`,
    ...names.map(name => `| \`${name}\` | ${columns.map(column => cell(column.results, name)).join(" | ")} |`)].join("\n");
};
