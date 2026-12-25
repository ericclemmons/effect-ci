// Test support: the Git endpoint with a real `git` client on one side and real Git
// storage (`git http-backend`) on the other. Storage behaves like live Artifacts
// where we know Artifacts differs from plain Git (recorded against Artifacts itself,
// see scripts/git-compat-live.ts):
// - a receive-pack that asks for `quiet` is answered with an empty 200 body, and
//   its refs do not move;
// - a receive-pack while another one runs on the same repository is refused with
//   `ERR artifacts_git_receive_pack_busy` (band 3 when the request asked for side-band);
// - a protocol v0 shallow fetch's round without `done` is answered as if it said
//   `done`, pack and all; Git then reads the leftover NAK where the next round's
//   shallow list belongs (`fatal: git fetch-pack: expected shallow list`).
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { basename, join } from "node:path";
import { runWithDeadline } from "./deadline.test-support.ts";
import type { Answered, RunIndex } from "./artifacts-push.ts";
import { gitEndpoint } from "./git-endpoint.ts";
import { gitReader } from "./git-reader.test-support.ts";
import { memoryQueues } from "./merge-queue.ts";

const httpBackend = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim() + "/git-http-backend";
export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const listen = (server: Server) => new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
const pktLine = (text: string) => `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;

/** Answer one request with git http-backend (CGI) over the bare repositories in `root`. */
type Sink = Pick<ServerResponse, "writeHead" | "write" | "end">;
const backend = (root: string, request: IncomingMessage, response: Sink, body?: Buffer) => new Promise<void>(resolve => {
  const url = new URL(request.url!, "http://storage");
  const child = spawn(httpBackend, [], { env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method!, CONTENT_TYPE: request.headers["content-type"] ?? "",
    // Git's wire protocol v2 reaches http-backend as GIT_PROTOCOL.
    ...(request.headers["git-protocol"] ? { GIT_PROTOCOL: String(request.headers["git-protocol"]) } : {}),
    ...(request.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: String(request.headers["content-encoding"]) } : {}),
    REMOTE_USER: "host", REMOTE_ADDR: "127.0.0.1" } });
  // Git may answer and stop before it read all of it, a refused push for one: what it answered counts.
  child.stdin.on("error", () => {});
  if (body) child.stdin.end(body); else request.pipe(child.stdin);
  let head = Buffer.alloc(0), sent = false;
  child.stdout.on("data", (chunk: Buffer) => {
    if (sent) return void response.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    const headers: string[] = head.subarray(0, end).toString().split("\r\n");
    const status = Number(headers.find(line => line.startsWith("Status:"))?.split(" ")[1] ?? 200);
    response.writeHead(status, Object.fromEntries(headers.filter(line => !line.startsWith("Status:")).map(line => line.split(/:\s*/, 2) as [string, string])));
    response.write(head.subarray(end + 4));
    sent = true;
  });
  child.on("close", () => { response.end(); resolve(); });
});

/** A runtime that keeps the runs, instead of the stand-in's own states. */
export interface RunsElsewhere {
  /** `file` reads what a commit's file.txt says. */
  readonly workflow: (file: (repository: string, revision: string) => string) => object;
  readonly events: (id: string, cursor?: number) => Promise<Response>;
}
export interface StorageOptions {
  readonly runs?: RunsElsewhere;
  /** How long a run is quiet before the push asks how it is, in ms: 2000 on a real host. */
  readonly pollMs?: number;
  /** Behave like live Artifacts (quiet, busy); otherwise a plain Git server. */
  readonly artifacts?: boolean;
  /** How long a receive-pack holds the repository (ms): Artifacts takes a while. */
  readonly holdMs?: number;
  /** The host times its calls, as standalone-worker.ts does. */
  readonly calls?: boolean;
  /** What a run's Workflow says it did, before how it ended. */
  readonly told?: (id: string) => ReadonlyArray<object>;
  /** Where the host keeps a commit's newest attempt: without one, a failed run isn't run again. */
  readonly index?: RunIndex;
  /** How long the host takes to record an answer, in ms. */
  readonly answerAfter?: number;
  /** How long a run takes to notice an answer the host recorded, in ms. */
  readonly takesAfter?: number;
  /** Why it takes no answer. */
  readonly takesNone?: string;
  /** How long it then works without saying anything, in ms. */
  readonly worksFor?: number;
  /** What a "ship" run asks, all at once: a step and its question. */
  readonly questions?: (run: string) => ReadonlyArray<readonly [step: string, title: string]>;
  /** How long a run's event stream takes to say its first event, in ms. */
  readonly eventsAfter?: number;
  /** Whether an earlier run answers a commit, so that it needs none. */
  readonly answered?: Answered;
  /** The queue main's `ci.ts` provides for a branch, and the branches it protects. Default: a queue for main. */
  readonly settings?: NonNullable<Parameters<typeof memoryQueues>[0]["settings"]>;
  readonly protects?: NonNullable<Parameters<typeof gitEndpoint>[1]["protects"]>;
  /** The password a Git request needs. Default: none is asked. */
  readonly signIn?: string;
  /** Runs a run's checks for real: whether they passed. Default: red when a text file says "broken". */
  readonly checks?: (run: { readonly id: string; readonly params: RunParameters; readonly storage: string }) => Promise<boolean>;
}
export interface RunParameters { readonly repository: string; readonly ref?: string; readonly revision: string; readonly queue?: { readonly base: string } }

/** Artifacts' answer to a push's first request, as recorded on 2026-12-23: it offers no `quiet`, and `HEAD` comes first. */
const offeredByArtifacts = async (root: string, request: IncomingMessage, response: ServerResponse) => {
  const chunks: Buffer[] = [];
  let status = 200, headers = {};
  await backend(root, request, { writeHead: (code: number, given: object) => { status = code; headers = given; }, write: (chunk: Buffer) => { chunks.push(chunk); }, end: () => {} } as unknown as Sink);
  const answer = Buffer.concat(chunks).toString(), repo = join(root, new URL(request.url!, "http://storage").pathname.replace(/\/info\/refs$/, ""));
  const refs = [...answer.matchAll(/([0-9a-f]{40}) (refs\/[^\0\n]+)/g)].map(([, sha, ref]) => ({ sha: sha!, ref: ref! }));
  response.writeHead(status, headers);
  if (status !== 200 || !refs.length) return void response.end(answer);
  const branch = git(repo, "symbolic-ref", "HEAD"), head = refs.find(({ ref }) => ref === branch);
  const [first, ...rest] = [...(head ? [{ sha: head.sha, ref: "HEAD" }] : []), ...refs];
  const able = `agent=gitty/1.0 object-format=sha1 report-status report-status-v2 delete-refs atomic ofs-delta side-band side-band-64k${head ? ` symref=HEAD:${branch}` : ""}`;
  response.end(`${pktLine("# service=git-receive-pack\n")}0000${pktLine(`${first!.sha} ${first!.ref}\0${able}\n`)}${rest.map(({ sha, ref }) => pktLine(`${sha} ${ref}\n`)).join("")}0000`);
};

/** Storage: bare repositories served by git http-backend. */
export const storage = async (root: string, options: StorageOptions = {}) => {
  const receiving = new Set<string>();
  const seen = { busy: 0, quiet: 0 };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://storage");
    if (options.artifacts && request.method === "POST" && url.pathname.endsWith("/git-upload-pack") && !String(request.headers["git-protocol"] ?? "").includes("version=2")) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      let body = Buffer.concat(chunks);
      if (request.headers["content-encoding"] === "gzip") { body = gunzipSync(body); delete request.headers["content-encoding"]; }
      const text = body.toString("latin1");
      // Artifacts answers a shallow fetch's rounds as if each said `done`: with the pack.
      if (/deepen /.test(text) && !text.endsWith("0009done\n")) body = Buffer.concat([body, Buffer.from("0009done\n")]);
      return void backend(root, request, response, body);
    }
    if (options.artifacts && request.method === "GET" && url.searchParams.get("service") === "git-receive-pack") return void offeredByArtifacts(root, request, response);
    if (!options.artifacts || request.method !== "POST" || !url.pathname.endsWith("/git-receive-pack"))
      return void backend(root, request, response);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const length = Number.parseInt(body.subarray(0, 4).toString(), 16) || 0;
    const first = body.subarray(4, length).toString("latin1");
    const caps: string[] = first.includes("\0") ? first.slice(first.indexOf("\0") + 1).trim().split(" ") : [];
    const repo = url.pathname.replace(/\/git-receive-pack$/, "");
    const answer = (text: string) => void response.writeHead(200, { "content-type": "application/x-git-receive-pack-result" }).end(text);
    if (receiving.has(repo)) {
      seen.busy++;
      return answer(caps.some(cap => cap.startsWith("side-band")) ? pktLine("\x03artifacts_git_receive_pack_busy\n") : pktLine("ERR artifacts_git_receive_pack_busy\n"));
    }
    if (caps.includes("quiet")) { seen.quiet++; return answer(""); }
    receiving.add(repo);
    try {
      if (length) await new Promise(resolve => setTimeout(resolve, options.holdMs ?? 150));
      await backend(root, request, response, body);
    } finally { receiving.delete(repo); }
  });
  return { server, port: await listen(server), seen };
};

/** A bare repository in `root` that takes pushes over http-backend. */
export const bareRepository = (root: string, name: string, branch = "main") => {
  const path = join(root, `${name}.git`);
  execFileSync("git", ["init", "--quiet", "--bare", "-b", branch, path]);
  git(path, "config", "http.receivepack", "true");
  // What Artifacts (and GitHub) allow: wants by reachable sha, and partial clones.
  git(path, "config", "uploadpack.allowReachableSHA1InWant", "true");
  git(path, "config", "uploadpack.allowFilter", "true");
  return path;
};

/** The host in front of storage that behaves like Artifacts, plus the same storage as a plain Git server. */
export const setup = async (options: StorageOptions = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "effect-ci-git-endpoint-"));
  const bare = join(dir, "storage");
  execFileSync("mkdir", ["-p", bare]);
  const artifactsStorage = await storage(bare, { artifacts: true, ...options });
  const plainStorage = await storage(bare);
  const repoPath = (name: string) => join(bare, `${name}.git`);
  const repositoryUrl = (name: string) => `http://127.0.0.1:${artifactsStorage.port}/${name}.git`;
  const states = new Map<string, string>(), outputs = new Map<string, unknown>(), waits = new Map<string, string>();
  const started: string[] = [];
  const storageOf = (repository: string) => repoPath(basename(repository, ".git"));
  const has = (cwd: string, revision: string, word: string) => spawnSync("git", ["grep", "-qI", word, revision], { cwd }).status === 0;
  // Text files only (-I): a random 16 MB blob says "ship" once in ~256 pushes, and its push then waits for an approval.
  // A run fails when any text file of its commit says "broken"; one that says "ship" waits
  // for approval of its deploy step, and passes when approved.
  const workflow = {
    create: async ({ id, params }: { id: string; params: RunParameters }) => {
      if (states.has(id)) throw Error("exists");
      started.push(id);
      const storage = storageOf(params.repository);
      if (options.checks) {
        states.set(id, "running");
        void options.checks({ id, params, storage }).then(passed => { states.set(id, passed ? "complete" : "errored"); },
          error => { console.error(error); states.set(id, "errored"); });
        return;
      }
      states.set(id, has(storage, params.revision, "broken") ? "errored" : has(storage, params.revision, "ship") ? "waiting" : "complete");
    },
    get: async (id: string) => {
      if (!states.has(id)) throw Error("not found");
      return { status: async () => ({ status: states.get(id), ...(states.get(id) === "complete" ? { output: outputs.get(id) ?? {} } : {}) }) };
    },
  } as unknown as Workflow<never>;
  if (options.runs) Object.assign(workflow, options.runs.workflow((repository, revision) => git(storageOf(repository), "show", `${revision}:file.txt`)));
  const ARTIFACTS = {
    create: async (name: string, options: { setDefaultBranch?: string } = {}) => {
      // As Artifacts: a second creation is refused, and changes nothing.
      if (existsSync(repoPath(name))) throw Object.assign(Error(`${name} already exists`), { code: "ALREADY_EXISTS" });
      bareRepository(bare, name, options.setDefaultBranch);
      return {};
    },
    get: async (name: string) => {
      const path = repoPath(name);
      return {
        info: async () => { if (!existsSync(path)) throw Object.assign(Error(`${name} not found`), { code: "NOT_FOUND" }); return { remote: repositoryUrl(name), defaultBranch: git(path, "symbolic-ref", "--short", "HEAD") }; },
        log: async ({ ref }: { ref: string }) => { try { return [{ hash: git(path, "rev-parse", "--verify", `${ref}^{commit}`) }]; } catch { return []; } },
        ...gitReader(path),
        createToken: async () => ({ plaintext: "token" }),
        [Symbol.dispose]() {},
      };
    },
  } as unknown as Artifacts;
  const environment = { ARTIFACTS, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
  /** What the queue does after its answer. */
  const left: Array<Promise<unknown>> = [];
  const queue = memoryQueues({ environment, workflow, ...(options.index ? { index: options.index } : {}), ...(options.answered ? { answered: options.answered } : {}), ...(options.settings ? { settings: options.settings } : {}), later: work => { left.push(work); } });
  // The host's approval route (github-cloudflare's resolveApproval): the decision ends the wait.
  const decisions: Array<{ path: string; authorization?: string; body: unknown }> = [];
  // The run's event stream: a waiting run published its request (github-cloudflare's approval handler).
  // Like live Workflows' subscribe(), the stream never ends by itself, not even once the run ended.
  const questionsOf = options.questions ?? (() => [["deploy", "Ship it?"]] as const), asking = new Set<string>(), answers = new Map<string, { readonly at: number; readonly decision: string }>();
  const asked = (id: string): object[] => {
    if (states.get(id) === "waiting") asking.add(id);
    return !asking.has(id) ? [] : questionsOf(id).flatMap(([step, title], n) => [
      { eventId: 2 * n + 1, type: "step_completed", timestamp: Date.now(), stepName: `approval:request:${step}${n || ""}-1`, output: { approval: { requestId: `${step}${n || ""}-request`, stepId: step, title, summary: "Lint and build passed.", path: `runs/${id}/approvals/${step}${n || ""}-request` } } },
      { eventId: 2 * n + 2, type: "wait_started", timestamp: Date.now(), stepName: `approval:${step}${n || ""}-1` },
      ...(answers.has(`${id} ${step}${n || ""}`) ? [{ type: "wait_completed", timestamp: answers.get(`${id} ${step}${n || ""}`)!.at, stepName: `approval:${step}${n || ""}-1` },
        { type: "step_completed", timestamp: Date.now(), stepName: `approval:answered:${step}${n || ""}-1`, output: { answered: { requestId: `${step}${n || ""}-request`, decision: answers.get(`${id} ${step}${n || ""}`)!.decision, actor: "ada@example.com" } } }] : []),
    ]).concat([...new Set(questionsOf(id).map(([step]) => step))].filter(step => !["running", "errored"].includes(states.get(id)!) && questionsOf(id).every(([other], n) => other !== step || answers.has(`${id} ${step}${n || ""}`)))
      .map(step => ({ type: "step_completed", timestamp: Date.now(), stepName: `check:"${step}"-1`, output: { check: step, result: "passed" } })) as never);
  };
  /** Whoever reads a waiting run's events hears of its answer as it comes. */
  const listeners = new Map<string, Set<() => void>>();
  const events = options.runs?.events ?? (async (id: string, cursor?: number) => new Response(new ReadableStream<Uint8Array>({ async start(controller) {
    if (options.eventsAfter) await new Promise(resolve => setTimeout(resolve, options.eventsAfter));
    if (cursor === undefined) for (const event of options.told?.(id) ?? []) controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
    if (cursor === undefined) {
      const send = (event: object) => { try { controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`)); } catch { /* Its reader left. */ } };
      asked(id).forEach(send);
      // One that ended before its reader came says it all again, its end included.
      if (asking.has(id) && ["complete", "errored"].includes(states.get(id)!)) send({ type: states.get(id) === "complete" ? "workflow_completed" : "workflow_errored", timestamp: Date.now() });
      listeners.set(id, (listeners.get(id) ?? new Set()).add(() => {
        asked(id).filter(event => (event as { type: string }).type === "wait_completed" || (event as { stepName?: string }).stepName?.startsWith("approval:answered:")).forEach(send);
        const passed = states.get(id) === "complete";
        if (passed) for (const step of new Set(questionsOf(id).map(([step]) => step))) send({ type: "step_completed", timestamp: Date.now(), stepName: `check:"${step}"-1`, output: { check: step, result: "passed" } });
        if (["complete", "errored"].includes(states.get(id)!)) send({ type: passed ? "workflow_completed" : "workflow_errored", timestamp: Date.now() });
      }));
    }
  } })));
  const host = createServer(async (request, response) => {
    // Stream the request through, as workerd does: Git's large pushes arrive chunked.
    const run = request.url!.match(/^\/runs\/([^/]+)\/events$/)?.[1];
    if (run) return void response.writeHead(states.has(run) ? 200 : 404).end([...options.told?.(run) ?? [], ...asked(run)].map(event => JSON.stringify(event)).join("\n"));
    const approval = request.url!.match(/^\/runs\/([^/]+)\/approvals\/(\w+)-request$/);
    if (approval && request.method === "POST") {
      if (options.takesNone) return void response.writeHead(409).end(`${options.takesNone}\n`);
      if (options.answerAfter) await new Promise(resolve => setTimeout(resolve, options.answerAfter));
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const decision = JSON.parse(Buffer.concat(chunks).toString()) as { decision: string };
      decisions.push({ path: request.url!, ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}), body: decision });
      const [, id, step] = approval as unknown as [string, string, string], tell = () => listeners.get(id)?.forEach(listener => listener());
      const take = () => {
        answers.set(`${id} ${step}`, { at: Date.now(), decision: decision.decision });
        if (decision.decision !== "rejected" && !questionsOf(id).every(([step], n) => answers.has(`${id} ${step}${n || ""}`))) return tell();
        const end = () => { states.set(id, decision.decision === "approved" ? "complete" : "errored"); tell(); };
        if (!options.worksFor) return end();
        states.set(id, "running"); tell();
        setTimeout(end, options.worksFor).unref();
      };
      if (options.takesAfter) setTimeout(take, options.takesAfter).unref(); else take();
      return void response.writeHead(200).end("{}");
    }
    const body = request.method === "POST" ? new ReadableStream<Uint8Array>({
      async start(controller) { for await (const chunk of request) controller.enqueue(new Uint8Array(chunk as Buffer)); controller.close(); },
    }) : undefined;
    const received = Date.now(), spans: Array<{ name: string; where: "worker"; start: number; end: number }> = [];
    if (options.signIn && request.headers.authorization !== `Basic ${Buffer.from(`ci:${options.signIn}`).toString("base64")}`) {
      request.resume();
      return void response.writeHead(401, { "www-authenticate": 'Basic realm="effect-ci"' }).end();
    }
    const calls = options.calls ? { calls: {
      time: async <A>(where: string, name: string, work: () => Promise<A>) => { const start = Date.now(); try { return await work(); } finally { spans.push({ name, where: where as "worker", start, end: Date.now() }); } },
      log: () => ({ received, answered: Date.now(), calls: spans.splice(0) }),
    } } : {};
    const answer = await gitEndpoint(new Request(`http://${request.headers.host}${request.url}`, { method: request.method!, ...(body ? { body, duplex: "half" } : {}),
      headers: Object.entries(request.headers).filter(([, value]) => typeof value === "string") as [string, string][] }), {
      ...calls, environment, workflow, queue, ...(options.protects ? { protects: options.protects } : {}), pollMs: options.pollMs ?? 20, ...(options.index ? { index: options.index } : {}), ...(options.answered ? { answered: options.answered } : {}),
      // The build of a project's image is a run of main's commit, red when it says "broken".
      setupImage: async repo => {
        const main = spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/main"], { cwd: repoPath(repo), encoding: "utf8" }).stdout.trim();
        if (!main) return { message: "nothing has landed yet" };
        const instanceId = `dependencies-${main}`;
        await workflow.create({ id: instanceId, params: { repository: repositoryUrl(repo), revision: main } as never });
        return { message: "building the project's image", instanceId };
      },
      runUrl: id => `http://127.0.0.1:${port}/runs/${id}`, events,
      waiting: async (_repo, _branch, id) => waits.has(id) ? [waits.get(id)!] : [],
    });
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) for await (const chunk of answer.body) response.write(chunk);
    response.end();
  });
  const port = await listen(host);
  const hostRemote = (name: string) => `http://127.0.0.1:${port}/git/${name}.git`;
  const remote = hostRemote("app");
  const work = join(dir, "work");
  execFileSync("git", ["init", "--quiet", "-b", "main", work]);
  for (const [key, value] of [["user.name", "agent"], ["user.email", "agent@example.invalid"], ["commit.gpgsign", "false"]]) git(work, "config", key!, value!);
  const commit = (message: string) => { writeFileSync(join(work, "file.txt"), `${message}\n`); git(work, "add", "."); git(work, "commit", "--quiet", "-m", message); return git(work, "rev-parse", "HEAD"); };
  // Async: the host serves from this same process.
  // A command other than git: its stdout too. `onOutput` sees everything so far, as it arrives.
  // `timeout` kills the command: a hang fails the test, not the whole run.
  const run = (cwd: string, args: string[], options: { command?: string; env?: NodeJS.ProcessEnv; timeout?: number;
    onOutput?: (output: string, child: ChildProcessWithoutNullStreams) => void } = {}) =>
    runWithDeadline(options.command ?? "git", args, { cwd, ...(options.env ? { env: options.env } : {}), timeoutMs: options.timeout, onOutput: options.onOutput,
      label: `${options.command ?? "git"} ${args.join(" ")}` });
  const push = (...refspecs: string[]) => run(work, ["push", remote, ...refspecs]);
  const storageHead = (ref: string) => { try { return git(repoPath("app"), "rev-parse", "--verify", ref); } catch { return undefined; } };
  const storageGit = (...args: string[]) => git(repoPath("app"), ...args);
  /** A plain Git server over the same storage: what `git` does without the host. */
  const plainRemote = (name: string) => { bareRepository(bare, name); return `http://127.0.0.1:${plainStorage.port}/${name}.git`; };
  return { dir, work, remote, port, environment, workflow, repository: repositoryUrl("app"), storagePath: repoPath("app"), commit, push, run, storageHead, storageGit, started, left, outputs, waits, decisions, plainRemote, hostRemote, seen: artifactsStorage.seen,
    // Everything ends: a push still following a waiting run would keep this process alive after its tests.
    close: async () => {
      for (const [id, state] of states) if (state === "waiting") states.set(id, "errored");
      // What the queue still does after a push's answer needs the storage below.
      while (left.length) await Promise.allSettled(left.splice(0));
      for (const server of [host, artifactsStorage.server, plainStorage.server]) { server.close(); server.closeAllConnections(); }
      rmSync(dir, { recursive: true, force: true });
    } };
};
