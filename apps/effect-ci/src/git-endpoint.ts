// The host is the Git remote: `git push cloudflare main` and `effect-ci push` are
// the same thing. The host serves Git's smart HTTP at /git/<repo>.git, forwards it
// to its own Artifacts repository with tokens it mints (pushers never hold an
// Artifacts token), and streams each pushed commit's CI run back on Git's progress
// channel, with any approval it waits for and where to answer it. The default
// branch is protected: its push is parked on a candidate ref and joins the
// branch's merge queue (merge-queue.ts), which stacks it on the commits ahead of
// it and lands it once it passed; otherwise Git reports
// `! [remote rejected] main -> main (<reason>)`. A new repository's default branch is its
// project's (`protectedBranch`), and no push changes it.
import * as CIInternal from "@effect-ci/ci/internal";
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import { replacedBy } from "./commit-checks.ts";
import { supersededBy } from "./superseded.ts";
import { answeredLines, noteLines, reusedLine, branchHead, queueRef, descends, dropCandidate, dropRef, landedRunId, receivePack, refusedByBudget, followedRun, followRefs, outcomeOf, mayExist, runState, setupRefs, startArtifactsBranchRun,
  type Answered, type AnsweredBy, type ArtifactsEnvironment, type RunIndex } from "./artifacts-push.ts";
import { unreadable, type MergeQueue } from "./merge-queue.ts";
import { answering, isNotAnswering, notAnswering } from "./answering.ts";
import { MissingObject } from "./read-object.ts";
import type { LandingSettings } from "./landing-settings.ts";
import { pushedParents } from "./pushed-commit.ts";
import { errorLines, firstError, installChatter } from "./failure-lines.ts";
import { answeredOf, checkEndOf, pushApprovalOf, type CheckEnd, type PushApproval, type RunEvent } from "./run-events.ts";
import { machineIn, RunSteps, whyRan } from "./run-steps.ts";
import { imageProgress } from "./image-build.ts";
import { callsHeader, callsLine, type Calls, type RequestCalls } from "./timed-calls.ts";

const zero = "0".repeat(40);
const sha = /^[a-f0-9]{40}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => (out.set(part, offset), offset + part.length), 0);
  return out;
};
export const pkt = (payload: Uint8Array | string) => {
  const bytes = typeof payload === "string" ? encoder.encode(payload) : payload;
  return concat(encoder.encode((bytes.length + 4).toString(16).padStart(4, "0")), bytes);
};
const flush = encoder.encode("0000");

/** pkt-lines from `offset` up to the next flush; `end` is just past it. */
export const readPkts = (body: Uint8Array, offset = 0): { lines: Uint8Array[]; end: number } => {
  const lines: Uint8Array[] = [];
  while (offset + 4 <= body.length) {
    const length = Number.parseInt(decoder.decode(body.subarray(offset, offset + 4)), 16);
    if (!Number.isFinite(length)) break;
    if (length === 0) return { lines, end: offset + 4 };
    lines.push(body.subarray(offset + 4, offset + length));
    offset += length;
  }
  return { lines, end: offset };
};

export interface RefUpdate { readonly before: string; readonly after: string; readonly ref: string }

/** The commands of a receive-pack request, its capabilities, and where the pack starts. */
export const parseReceivePack = (body: Uint8Array) => {
  const commands = readPkts(body);
  let capabilities: string[] | undefined;
  const updates: RefUpdate[] = [];
  // A shallow clone's push opens with `shallow <sha>` lines; storage gets them as they came.
  const shallow: Uint8Array[] = [];
  commands.lines.forEach(line => {
    let text = decoder.decode(line).replace(/\n$/, "");
    if (text.startsWith("shallow ")) return void shallow.push(line);
    // The first command carries the capabilities.
    if (!capabilities && text.includes("\0")) {
      const [command, caps] = text.split("\0") as [string, string];
      capabilities = caps.trim().split(" ").filter(Boolean);
      text = command;
    }
    const [before, after, ref] = text.split(" ");
    if (before && after && ref && sha.test(before) && sha.test(after)) updates.push({ before, after, ref });
  });
  // Push options (`git push -o`) follow the commands; Artifacts gets none.
  capabilities ??= [];
  const pack = capabilities.includes("push-options") ? readPkts(body, commands.end).end : commands.end;
  return { updates, capabilities, shallow, pack: body.subarray(pack) };
};

/** Git's progress channel (2) and result channel (1), when the client asked for side-band. */
const band = (channel: 1 | 2, bytes: Uint8Array, size: number) => {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += size - 5)
    chunks.push(pkt(concat(new Uint8Array([channel]), bytes.subarray(offset, offset + size - 5))));
  return concat(...chunks);
};

/** report-status: `ok <ref>` or `ng <ref> <reason>` for every command the client sent. */
const report = (unpack: string, results: ReadonlyArray<{ ref: string; error?: string }>) =>
  concat(pkt(`unpack ${unpack}\n`), ...results.map(({ ref, error }) => pkt(error ? `ng ${ref} ${error}\n` : `ok ${ref}\n`)), flush);

const parseReport = (body: Uint8Array) => {
  const status = new Map<string, string | undefined>();
  let unpack = "ok";
  for (const line of readPkts(body).lines) {
    const text = decoder.decode(line).replace(/\n$/, "");
    if (text.startsWith("unpack ")) unpack = text.slice(7);
    else if (text.startsWith("ok ")) status.set(text.slice(3), undefined);
    else if (text.startsWith("ng ")) { const [, ref, ...reason] = text.split(" "); status.set(ref!, reason.join(" ") || "rejected"); }
  }
  return { unpack, status };
};

/** Artifacts doesn't offer `quiet`, and Git says that nobody watches a push in a terminal only to a server that does.
 * `forward` never passes it on. */
export const offerQuiet = (advertised: Uint8Array): Uint8Array => {
  for (let offset = 0, length: number; offset + 4 <= advertised.length; offset += length || 4) {
    length = Number.parseInt(decoder.decode(advertised.subarray(offset, offset + 4)), 16);
    if (!Number.isFinite(length)) break;
    // What the server can do follows the first ref, after a zero byte.
    const line = advertised.subarray(offset + 4, offset + length), zero = line.indexOf(0);
    if (zero < 0) continue;
    const able = decoder.decode(line.subarray(zero + 1)).trimEnd().split(" ");
    if (able.includes("quiet")) break;
    return concat(advertised.subarray(0, offset), pkt(concat(line.subarray(0, zero + 1), encoder.encode(`${[...able, "quiet"].join(" ")}\n`))), advertised.subarray(offset + length));
  }
  return advertised;
};

const gunzip = async (bytes: Uint8Array) =>
  new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());

/** A protocol v0 fetch request that is a round without `done`, and whether it sent haves. */
const roundWithoutDone = (request: Uint8Array) => decoder.decode(request.subarray(Math.max(0, request.length - 9))).endsWith("0009done\n") ? undefined
  : { haves: decoder.decode(request).includes("have ") };

/** The answer to a v0 round without `done` ends where Git's does: after the shallow
 * list when the round sent no haves, else at its ACK/NAK. Live Artifacts answers a
 * shallow fetch's round as if it said `done`, NAK and pack included, and Git then reads
 * those leftovers as the next round's answer (`expected shallow list`). A pack that
 * follows `ACK … ready` (no-done) is Git's own and stays. */
const endRound = (haves: boolean) => {
  let buffer = new Uint8Array(), passing = false;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (passing) return controller.enqueue(chunk);
      buffer = concat(buffer, chunk);
      let offset = 0;
      while (offset + 4 <= buffer.length) {
        const length = Number.parseInt(decoder.decode(buffer.subarray(offset, offset + 4)), 16);
        if (!Number.isFinite(length)) { passing = true; break; }
        const size = length === 0 ? 4 : length;
        if (offset + size > buffer.length) break;
        const payload = buffer.subarray(offset + 4, offset + size);
        if (payload.length && (payload[0]! <= 3 || decoder.decode(payload.subarray(0, 4)) === "PACK")) {
          controller.enqueue(buffer.subarray(0, offset));
          controller.terminate();
          return;
        }
        offset += size;
        if (length === 0 && !haves) { controller.enqueue(buffer.subarray(0, offset)); controller.terminate(); return; }
        if (/^ACK \S+ ready/.test(decoder.decode(payload))) { passing = true; break; }
      }
      if (passing) { controller.enqueue(buffer); return; }
      controller.enqueue(buffer.subarray(0, offset));
      buffer = buffer.subarray(offset);
    },
    flush(controller) { if (buffer.length) controller.enqueue(buffer); },
  });
};

export interface GitHost {
  /** The branches that are protected as the default one is (`CI.protect`), or have a merge queue (`CI.mergeQueue`). */
  readonly protects?: (repo: string, defaultBranch: string) => Promise<Pick<LandingSettings, "protects" | "unread">>;
  /** This request's calls, each with its time; `log` writes them down once a push heard its answer. */
  readonly calls?: Calls & { readonly log: (request: string, more?: Readonly<Record<string, number>>) => RequestCalls };
  readonly environment: ArtifactsEnvironment & { readonly ARTIFACTS: Artifacts };
  readonly workflow: Workflow<WorkflowParameters>;
  readonly index?: RunIndex;
  /** The run's NDJSON event stream from `cursor` (the host's own /runs/<id>/events). */
  readonly events: (instanceId: string, cursor?: number) => Promise<Response>;
  /** What a branch's run waits for: an earlier run of the same check. */
  readonly waiting?: (repo: string, branch: string, instanceId: string) => Promise<ReadonlyArray<string>>;
  /** The green run that answers a branch's commit with no run of its own (kept-plan.ts). */
  readonly answered?: Answered;
  /** Where a person can follow a run. */
  readonly runUrl: (instanceId: string) => string;
  /** The protected branch's merge queue (merge-queue.ts). */
  readonly queue: (repo: string, branch: string) => MergeQueue;
  /** Gets ready for a signed-in push while storage takes it: `landing`, the commit it asks the default branch to take. Reads only. */
  readonly prepare?: (repo: string, repository: string, landing?: { readonly branch: string; readonly commit: string }) => Promise<unknown>;
  /** Starts the image `ci setup` asked for (dependency-image.ts setupDependencies): what it says, and the build's run. */
  readonly setupImage?: (repo: string) => Promise<{ readonly message: string; readonly instanceId?: string }>;
  /** How often a waiting push asks its queue (ms). */
  readonly pollMs?: number;
  /** How long a Container may take to start before the push says so. */
  readonly containerWaitMs?: number;
  /** What this push's runs did, as it follows them. */
  readonly ran?: RunSteps;
  /** What the runs a push follows do right now, for when there is nothing new to say. */
  readonly doing?: Set<() => string | undefined>;
  /** The pusher is a `ci push` that wants to know what this push did here. */
  readonly tellCalls?: boolean;
  /** Nobody watches this push in a terminal, as when an agent pushes: Git asks for `quiet` then. Its reader may see
   * nothing before it ends (`git push | tail`), so it ends once the run only waits for a person. */
  readonly unwatched?: boolean;
  /** What this push says last, after all its runs. */
  readonly last?: string[];
}

const untimed: Calls = { time: (_where, _name, work) => work() };

const route = /^\/git\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/;

export const isGitRoute = (pathname: string) => route.test(pathname);

/** The repository with a token for it that simply expires, or undefined when there is none. Any other failure is thrown: it must not read as a new repository. */
const existing = (binding: Artifacts, repo: string, scope: "read" | "write", seconds: number) => {
  const code = (error: unknown) => (error as { readonly code?: unknown } | undefined)?.code;
  const open = async () => {
    try {
      const repository = await binding.get(repo);
      // Asked for together, but only `info` says whether it exists.
      const early = repository.createToken(scope, seconds);
      early.catch(() => undefined);
      const close = () => { repository[Symbol.dispose]?.(); };
      const { remote, defaultBranch } = await repository.info().catch((error: unknown) => { close(); throw error; });
      const token = early.catch(() => repository.createToken(scope, seconds));
      // The handle closes only after: a call on a closed one never arrives.
      token.catch(() => undefined).finally(close);
      // Waited for as long as a read, never asked for a second time.
      const minted = answering("token", () => token);
      minted.catch(() => undefined);
      return { remote, defaultBranch, minted };
    } catch (error) {
      if (typeof code(error) === "string" && code(error) !== "NOT_FOUND") throw error;
      return undefined;
    }
  };
  return retryInternal(() => answering("open", open), 500, 5, error => /_IN_PROGRESS$|^INTERNAL_ERROR$/.test(String(code(error))));
};

/** What a repository without a ref tells a push. */
const emptyRepository = concat(pkt("# service=git-receive-pack\n"), flush,
  pkt(`${zero} capabilities^{}\0report-status side-band-64k delete-refs ofs-delta atomic quiet object-format=sha1 agent=effect-ci\n`), flush);

/** The default branch of a repository its first push creates, protected from then on: the project's own, which `ci push`
 * names (packages/cli/src/push.ts); else `main` or `master` when the push brings it; else `main`. Never another branch
 * because it came first: the project's real one would be left without checks, for good. */
const protectedBranch = (updates: ReadonlyArray<RefUpdate>, project: string | null): string => {
  // What Artifacts takes as a default branch; Git allows more (`fix#12`).
  if (project && /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(project) && !project.includes("..") && !/[/.]$/.test(project)) return project;
  return ["main", "master"].find(name => updates.some(({ ref, after }) => ref === `refs/heads/${name}` && after !== zero)) ?? "main";
};

/** A branch name as `ci push` sends it, for a header holds no `größe`; as it came when that gives none. */
const sentName = (name: string) => { try { const sent = decodeURIComponent(name); return /[\x00-\x20\x7f]/.test(sent) ? name : sent; } catch { return name; } };

/** Refuses every ref of a push, in Git's own words: `! [remote rejected] main -> main (<reason>)`. */
const refusedPush = ({ updates, capabilities }: ReturnType<typeof parseReceivePack>, error: string) => {
  const body = report("ok", updates.map(({ ref }) => ({ ref, error })));
  return new Response(capabilities.includes("side-band-64k") ? concat(band(1, body, 65520), flush) : body,
    { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
};

/** Answers a push that asks nothing of a repository that doesn't exist, and creates none. */
const noRepository = (updates: ReadonlyArray<RefUpdate>, capabilities: ReadonlyArray<string>) => {
  const headers = { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" };
  if (!updates.length) return new Response(new Uint8Array(), { headers });
  const answer = report("ok", updates.map(({ ref }) => ({ ref })));
  if (!capabilities.includes("side-band-64k")) return new Response(answer, { headers });
  return new Response(concat(band(2, encoder.encode("effect-ci: nothing has landed yet: the first push installs, and the commit it lands builds the project's image\n"), 65520),
    band(1, answer, 65520), flush), { headers });
};

/** The default branch a push created the repository with; `guessed` when it may not be the project's, `other` what the
 * pusher's clone calls the default instead, `refused` the project's own when no repository can have it. */
interface Made { readonly branch: string; readonly guessed: boolean; readonly other?: string; readonly refused?: string }

/** What a push's first request (`GET info/refs`) opened, for its second one, the upload: the same pusher's, on the same
 * repository, once. In this isolate's memory only, never sent or stored; another isolate opens the repository again. */
const openedFor = new Map<string, { readonly remote: string; readonly defaultBranch: string; readonly minted: Promise<{ readonly plaintext: string }>; readonly until: number }>();
/** The token lives 60 s from the first request. A small upload that starts within the first 15 s is long done by then. */
const reuseMs = 15_000, reuseBytes = 1_000_000;
const pusherOf = async (request: Request, repo: string) => {
  const signIn = request.headers.get("authorization");
  return signIn ? `${repo} ${[...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signIn)))].map(byte => byte.toString(16).padStart(2, "0")).join("")}` : undefined;
};
const takeOpened = async (request: Request, repo: string) => {
  const key = await pusherOf(request, repo), opened = key ? openedFor.get(key) : undefined;
  if (!key || !opened) return undefined;
  openedFor.delete(key);
  const size = Number(request.headers.get("content-length") ?? NaN);
  return Date.now() < opened.until && size <= reuseBytes ? opened : undefined;
};

/** GET info/refs and POST git-upload-pack / git-receive-pack for /git/<repo>.git. */
export async function gitEndpoint(request: Request, host: GitHost): Promise<Response> {
  try { return await answer(request, host); }
  catch (error) {
    if (!isNotAnswering(error)) throw error;
    // Git prints a plain-text body as the remote's words.
    return new Response(`${notAnswering}\n`, { status: 503, headers: { "content-type": "text/plain", "cache-control": "no-cache" } });
  }
}

async function answer(request: Request, host: GitHost): Promise<Response> {
  const url = new URL(request.url);
  const [, repo, suffix] = url.pathname.match(route) ?? [];
  if (!repo || !suffix) return new Response("Use https://<host>/git/<repo>.git as the Git remote\n", { status: 404 });
  const service = suffix === "/info/refs" ? url.searchParams.get("service") : suffix.slice(1);
  if (service !== "git-upload-pack" && service !== "git-receive-pack" ||
      (suffix === "/info/refs") !== (request.method === "GET"))
    return new Response("Smart HTTP only (git-upload-pack, git-receive-pack)\n", { status: 400 });
  const binding = host.environment.ARTIFACTS;
  const pushes = suffix === "/git-receive-pack", advertises = suffix === "/info/refs";
  const scope = service === "git-receive-pack" ? "write" : "read", seconds = advertises ? 60 : 600;
  // Git probes a large push with an empty request first; receive-pack answers that with nothing.
  if (pushes && request.headers.get("content-length") === "4") return receivedNothing();
  // Beside each other: the upload, the repository and, once the upload names its refs, the budget.
  const upload = pushes ? (host.calls ?? untimed).time("network", "upload the pack", () => request.arrayBuffer()).then(buffer => {
    const bytes = new Uint8Array(buffer);
    return { bytes, budget: startsRuns(parseReceivePack(bytes).updates).length ? (host.calls ?? untimed).time("worker", "refusedByBudget", () => refusedByBudget(host.index)) : undefined };
  }) : undefined;
  const known = pushes ? await takeOpened(request, repo) : undefined, asked = Date.now();
  // Its line in the host's log says how often this helps.
  if (known) await (host.calls ?? untimed).time("worker", "reused the push's token", async () => undefined);
  const [opened] = await Promise.all([known ?? existing(binding, repo, scope, seconds).catch(async (error: unknown) => {
    // Git shows no body of a push that fails, only what its report says.
    if (!upload || !isNotAnswering(error)) throw error;
    return refusedPush(parseReceivePack((await upload).bytes), notAnswering);
  }), upload]);
  if (opened instanceof Response) return opened;
  let repository = opened;
  let made: Made | undefined;
  /** The project's default branch, as `ci push` knows it: `?master` is a guess, `?main develop` one that the pusher's
   * clone doesn't share. `?`, or `? master` with what the clone says: create nothing. */
  const named = request.headers.get("effect-ci-default-branch"), asks = /^\?( |$)/.test(named ?? "");
  const [project, other] = (named ?? "").replace("?", "").trim().split(" ").map(sentName);
  if (!repository) {
    if (service !== "git-receive-pack") return new Response(`Repository ${repo} not found\n`, { status: 404 });
    // Its default branch is set only when it is created, and what the push brings isn't known yet.
    // `ci push` asks first, then comes back with the project's default branch. Git would print a body.
    if (asks) return new Response(null, { status: 404 });
    if (request.method === "GET") return new Response(emptyRepository, { headers: { "content-type": "application/x-git-receive-pack-advertisement", "cache-control": "no-cache" } });
    const { updates, capabilities } = parseReceivePack((await upload!).bytes);
    // `ci setup` may come before the first push.
    if (updates.every(({ ref }) => ref.startsWith(setupRefs) || ref.startsWith(followRefs))) return noRepository(updates, capabilities);
    const branch = protectedBranch(updates, project || null);
    // One creation wins. A push that comes second is one to an existing repository, whose branch is set.
    const failed = await binding.create(repo, { setDefaultBranch: branch }).then(() => undefined, (error: unknown) => ({ error }));
    repository = await existing(binding, repo, scope, seconds);
    if (!repository) throw failed?.error ?? Error(`Repository ${repo} was not created`);
    if (!failed) made = { branch, guessed: named ? named.startsWith("?") || branch !== project : !updates.some(({ ref }) => ref === `refs/heads/${branch}`),
      ...(other ? { other } : {}), ...(project && branch !== project ? { refused: project } : {}) };
  }
  const { remote, defaultBranch, minted } = repository;
  try {
    const authorization = `Bearer ${(await minted).plaintext}`;
    const upstream = (path: string, init: RequestInit) => fetch(`${remote}${path}`, { ...init,
      headers: { ...init.headers as Record<string, string>, authorization, "git-protocol": request.headers.get("git-protocol") ?? "" } });
    if (advertises) {
      const { response, body } = await (host.calls ?? untimed).time("worker", "fetch info/refs", async () => {
        const response = await answering("refs", () => upstream(`/info/refs?service=${service}`, { method: "GET" }), unused => unused.body?.cancel());
        return { response, body: await response.arrayBuffer() };
      });
      if (response.ok && scope === "write") {
        for (const [key, { until }] of openedFor) if (until < Date.now()) openedFor.delete(key);
        const key = await pusherOf(request, repo);
        if (key) openedFor.set(key, { remote, defaultBranch, minted: Promise.resolve(await minted), until: asked + reuseMs });
      }
      const said = scope === "write" ? host.calls?.log("GET info/refs") : undefined;
      return new Response(response.ok && scope === "write" ? offerQuiet(new Uint8Array(body)) as Uint8Array<ArrayBuffer> : body, { status: response.status, headers: { ...(said ? { [callsHeader]: JSON.stringify(said) } : {}), "content-type": response.headers.get("content-type") ?? `application/x-${service}-advertisement`, "cache-control": "no-cache" } });
    }
    if (upload) {
      const { bytes, budget } = await upload;
      return await forwardPush(bytes, { ...host, repo, remote, defaultBranch, authorization, tellCalls: request.headers.has(callsHeader), ...(budget ? { budget } : {}), ...(made ? { made } : project ? { project } : {}) });
    }
    const encoding = request.headers.get("content-encoding");
    const body = new Uint8Array(await request.arrayBuffer());
    const response = await upstream("/git-upload-pack", { method: "POST", body: body as Uint8Array<ArrayBuffer>,
      headers: { "content-type": "application/x-git-upload-pack-request", ...(encoding ? { "content-encoding": encoding } : {}) } });
    const v0Round = request.headers.get("git-protocol")?.includes("version=2") ? undefined : roundWithoutDone(encoding === "gzip" ? await gunzip(body) : body);
    const answer = v0Round ? response.body?.pipeThrough(endRound(v0Round.haves)) : response.body;
    return new Response(answer, { status: response.status, headers: { "content-type": "application/x-git-upload-pack-result", "cache-control": "no-cache" } });
  } catch (error) {
    if (upload && isNotAnswering(error)) return refusedPush(parseReceivePack((await upload).bytes), notAnswering);
    throw error;
  }
}

const receivedNothing = () => new Response(new Uint8Array(), { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
/** The updates that start a run. */
const startsRuns = (updates: ReadonlyArray<RefUpdate>) => updates.filter(({ ref, after }) => after !== zero && (ref.startsWith("refs/heads/") || ref.startsWith(setupRefs)));

/** What receive-pack answers for the other refs of an atomic push that failed. */
const atomicFailure = "atomic push failure";

/** Send ref updates and the pack to storage; the error for each ref that did not move. */
async function forward(context: Pick<GitHost, "calls"> & { readonly repo: string; readonly remote: string; readonly authorization: string },
  updates: ReadonlyArray<RefUpdate>, capabilities: ReadonlyArray<string>, pack: Uint8Array, shallow: ReadonlyArray<Uint8Array>) {
  // Never `quiet`: Artifacts answers a quiet push with an empty body, no report at all,
  // and the pusher then reads that as a broken protocol (`bad band`).
  const caps = ["report-status", ...capabilities.filter(cap => /^(object-format=|agent=|ofs-delta$|atomic$)/.test(cap))];
  const commands = updates.map((update, index) => pkt(`${update.before} ${update.after} ${update.ref}${index === 0 ? `\0 ${caps.join(" ")}` : ""}\n`));
  // Storage sometimes answers a push with no report at all: send it again.
  let answer: ReturnType<typeof parseReport> & { raw: string } = { unpack: "ok", status: new Map(), raw: "" };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    const { response, bytes } = await (context.calls ?? untimed).time("worker", "fetch git-receive-pack", () =>
      receivePack(fetch, `${context.remote}/git-receive-pack`, concat(...shallow.map(line => pkt(line)), ...commands, flush, pack), context.authorization));
    answer = response.ok ? { ...parseReport(bytes), raw: decoder.decode(bytes).slice(0, 200) } : { unpack: `error HTTP ${response.status}`, status: new Map(), raw: decoder.decode(bytes).slice(0, 200) };
    if (updates.every(update => answer.status.has(update.ref))) break;
    console.error("[git] storage gave no report", { repo: context.repo, attempt, status: response.status, raw: answer.raw });
  }
  const errors = new Map(updates.map(update => [update.ref, answer.status.has(update.ref) ? answer.status.get(update.ref)
    : answer.unpack === "ok" ? `no report from storage${answer.raw ? `: ${JSON.stringify(answer.raw.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 120))}` : ""}` : answer.unpack]));
  return { unpack: answer.unpack, errors };
}

async function forwardPush(body: Uint8Array, given: GitHost & {
  readonly repo: string; readonly remote: string; readonly defaultBranch: string;
  readonly authorization: string;
  readonly budget?: ReturnType<typeof refusedByBudget>;
  /** The default branch, when this push created the repository with it. */
  readonly made?: Made;
  /** What the pusher's project calls its default branch, in a repository that exists. */
  readonly project?: string;
}): Promise<Response> {
  const received = Date.now();
  const { updates, capabilities, shallow, pack } = parseReceivePack(body);
  const ran = new RunSteps(), doing = new Set<() => string | undefined>(), context = { ...given, ran, doing, unwatched: capabilities.includes("quiet"), last: [] as string[] };
  const { repo, defaultBranch } = context;
  if (!updates.length) return receivedNothing();
  const protectedRef = `refs/heads/${defaultBranch}`;
  // Beside the default branch, those its ci.ts protects or gives a merge queue: they never move here either.
  const asked = updates.some(({ ref }) => ref.startsWith("refs/heads/") && ref !== protectedRef) ? await context.protects?.(repo, defaultBranch).catch((error): Pick<LandingSettings, "protects" | "unread"> => ({ protects: [], unread: String(error) })) : undefined;
  const others = asked?.protects ?? [];
  const protectedRefs = new Set([protectedRef, ...others.map(branch => `refs/heads/${branch}`)]), branchOf = (ref: string) => ref.slice(11);
  const sideBand = capabilities.includes("side-band-64k") ? 65520 : capabilities.includes("side-band") ? 1000 : 0;
  const results = new Map<string, string | undefined>();
  // Once the budget is used, a push that would start a run is refused whole, so the same push works later.
  const running = startsRuns(updates), budget = await context.budget ?? { lines: [] };
  if (budget.refused) for (const { ref } of running) results.set(ref, budget.refused);
  // The default branch never moves here: its commit is parked until it passed.
  const forwarded: RefUpdate[] = [];
  const gated: RefUpdate[] = [];
  for (const update of updates) {
    if (results.has(update.ref) || update.ref.startsWith(followRefs)) continue;
    if (!protectedRefs.has(update.ref)) forwarded.push(update);
    else if (update.after === zero) results.set(update.ref, `${branchOf(update.ref)} is protected: it cannot be deleted`);
    else { gated.push(update); forwarded.push({ before: zero, after: update.after, ref: queueRef(branchOf(update.ref), update.after) }); }
  }
  // `git push --atomic`: all or nothing. The other refs wait for the default branch's checks.
  const atomic = capabilities.includes("atomic");
  if (atomic && results.size) for (const update of updates) if (!results.has(update.ref)) results.set(update.ref, atomicFailure);
  const held = atomic && gated.length ? forwarded.filter(update => !gated.some(entry => queueRef(branchOf(entry.ref), entry.after) === update.ref)) : [];
  let unpack = "ok";
  if (atomic && results.size) forwarded.length = 0;
  const now = forwarded.filter(update => !held.includes(update));
  if (now.length) {
    // Nobody waits for it, and without it the push goes on as well, only later.
    if (running.length && !budget.refused) void context.prepare?.(repo, context.remote, gated[0] && { branch: branchOf(gated[0].ref), commit: gated[0].after }).catch(error => console.warn("[git] not prepared", String(error)));
    const answer = await forward(context, now, capabilities, pack, shallow);
    unpack = answer.unpack;
    for (const update of now) {
      const error = answer.errors.get(update.ref);
      const candidate = gated.find(entry => queueRef(branchOf(entry.ref), entry.after) === update.ref);
      // A candidate ref left by an earlier push of the same commit is fine: its objects are here.
      if (candidate) { if (error && !/stale|exists|reject/.test(error)) results.set(candidate.ref, error); }
      else results.set(update.ref, error);
    }
  }
  const stored = Date.now();

  const finish = async (progress: (line: string) => void) => {
    // What it says about the push, not about a run: an agent that gets only the result reads it too.
    const notes: string[] = [], note = (line: string) => { notes.push(line); progress(line); };
    let earlier: AnsweredBy | undefined;
    budget.lines.forEach(note);
    if (asked?.unread) note(`${defaultBranch}'s ci.ts couldn't be read here, so any CI.protect or CI.mergeQueue in it for another branch doesn't hold: ${asked.unread.split("\n")[0]!.slice(0, 200)}`);
    if (context.made) {
      note(`${repo} is new, and ${context.made.branch} is its protected branch: a push lands there at once and its checks run after it, unless ci.ts provides CI.mergeQueue()`);
      if (context.made.guessed) note(`that can't be changed later. ${context.made.refused ? `${context.made.refused} can't be protected: use letters, digits, ".", "_", "-" and "/", with a letter or digit first`
        : `If your project's main branch is ${context.made.other ? `${context.made.other}, as this clone says` : "another, such as master"}, push that one first, to a new repository name`}`);
    }
    // Beside the run's start, not before it: the pusher's checks don't wait on it.
    const tasks: Promise<void>[] = [];
    // From the whole upload to a queued run: no Workflow step covers it.
    const queued = () => console.info("[phase] push", { bytes: body.byteLength, store: stored - received, queue: Date.now() - stored });
    // A push that also moves the default branch ends once it decided (ci merge): a branch run
    // pushed with it, which may wait days for an approval, is no longer followed then.
    const decided = new AbortController();
    let checked = gated.some(update => !results.get(update.ref));
    /** What a stored branch's failed checks come to: the push's last lines, where `tail` finds them. */
    const failed: string[] = [];
    const of = (branch: string, commit: string) => ({ branch, commit, protected: protectedRefs.has(`refs/heads/${branch}`) });
    // Pushed branches: start each commit's run and stream it; the branch already moved.
    const runBranch = (update: RefUpdate) => {
      if (protectedRefs.has(update.ref) || !update.ref.startsWith("refs/heads/") || update.after === zero || results.get(update.ref)) return;
      checked = true;
      tasks.push((async () => {
        const run = await (context.calls ?? untimed).time("worker", "startArtifactsBranchRun", () =>
          startArtifactsBranchRun(context.environment, context.workflow, context.index, repo, update.ref, update.after, context.answered, update.before));
        queued();
        if (!run) return;
        const label = `${update.ref.slice(11)} ${update.after.slice(0, 7)}`;
        if ("answered" in run) { earlier = run.answered; ran.reused(earlier.reused ?? []); }
        if ("answered" in run) return answeredLines(label, run.answered, run.answered.link ? `: ${context.runUrl(run.answered.link)}` : "").forEach(progress);
        const signal = gated.length ? decided.signal : undefined;
        const verdict = `✗ ${label}: checks failed`, last: string[] = [];
        const outcome = await follow(context, run.instanceId, line => line.startsWith(verdict) || last.length && line.startsWith("  ") ? void last.push(line) : progress(line), label, of(update.ref.slice(11), update.after), context.unwatched ? {} : undefined, signal, async () => await context.waiting?.(repo, update.ref.slice(11), run.instanceId) ?? []);
        if (last.length) failed.push(...last, `${update.ref.slice(11)} is stored all the same: its checks run after the push`);
        if (outcome === "running" && signal?.aborted)
          progress(`${label}: still running; follow it at ${context.runUrl(run.instanceId)}`);
      })().catch(error => progress(`✗ could not start the run of ${update.after.slice(0, 7)}: ${String(error)}`)));
    };
    updates.filter(update => !held.includes(update)).forEach(runBranch);
    // A project on `master`, in a repository whose default branch is `main`: without a word, nothing would ever land.
    const branches = updates.filter(({ ref, after }) => ref.startsWith("refs/heads/") && !protectedRefs.has(ref) && after !== zero && !results.get(ref));
    // One the pusher's clone calls the default is told so on every push: its red commits move it.
    const theirs = context.project !== defaultBranch && branches.some(({ ref }) => ref === `refs/heads/${context.project}`);
    if (branches.length && (!gated.length || theirs) && !context.made?.guessed) tasks.push((async () => {
      if (gated.length || await branchHead(context.environment, repo, defaultBranch) !== zero)
        return theirs ? note(`${context.project} isn't protected: this repository's protected branch is ${defaultBranch}, and that can't be changed later. CI.protect in ${defaultBranch}'s ci.ts protects ${context.project} too. To have it as the default branch, push it first, to a new repository name`) : undefined;
      const pushed = branches[0]!.ref.slice(11);
      note(`nothing lands from ${pushed}: this repository's protected branch is ${defaultBranch}, which has no commit yet. If ${pushed} is what you deploy: git push <remote> ${pushed}:${defaultBranch}`);
    })().catch(error => console.warn("[git] default branch not read", String(error))));
    // `ci setup`: start the build of the project's image. Nothing waits for it.
    for (const update of updates) if (context.setupImage && update.ref.startsWith(setupRefs) && update.after !== zero && !results.get(update.ref))
      tasks.push((async () => {
        try {
          progress((await context.setupImage!(repo)).message);
        } finally { await dropRef(context.environment, repo, update.ref, update.after); }
      })().catch(error => progress(`the project's image was not built, so checks install: ${String(error).slice(0, 200)}`)));
    for (const { ref } of updates) if (ref.startsWith(followRefs) && !results.has(ref)) tasks.push((async () => {
      const [, branch, commit] = ref.slice(followRefs.length).match(/^(.+)\/([0-9a-f]{40})$/) ?? [];
      const run = branch && commit && await followedRun(context.workflow, context.index, repo, defaultBranch, branch, commit);
      if (!run || !await runState(context.workflow, run)) return void results.set(ref, "no run of that commit on that branch");
      // An answer sent just before this takes a moment to reach the run.
      const outcome = await follow(context, run, progress, `${commit.slice(0, 7)} on ${branch}`, of(branch, commit), { ms: 5 * (context.pollMs ?? 2000) });
      results.set(ref, outcome === "failed" ? "checks failed" : undefined);
    })().catch(error => { results.set(ref, `could not follow it: ${String(error).slice(0, 120)}`); }));
    // The default branch: check first, then move it.
    const gates = gated.filter(update => !results.get(update.ref)).map(update => (async () => {
      results.set(update.ref, await gate({ ...context, defaultBranch: branchOf(update.ref) }, update, pushedParents(pack, update.after), progress, queued, by => { earlier = by; ran.reused(by.reused ?? []); }));
    })().catch(error => { results.set(update.ref, isNotAnswering(error) ? notAnswering : `effect-ci could not check it: ${String(error).slice(0, 120)}`); }));
    tasks.push(...gates);
    if (gates.length) void Promise.all(gates).then(() => decided.abort());
    if (held.length) {
      await Promise.all(gates);
      if (gated.some(update => results.get(update.ref))) {
        // The default branch was refused: so is the rest (Git's own words for it).
        held.forEach(update => results.set(update.ref, atomicFailure));
        progress(`✗ --atomic: ${held.map(update => update.ref.replace(/^refs\/heads\//, "")).join(", ")} not updated either`);
      } else {
        using artifacts = await context.environment.ARTIFACTS.get(repo);
        const token = await artifacts.createToken("write", 600);
        const answer = await forward({ ...context, authorization: `Bearer ${token.plaintext}` }, held, capabilities, pack, shallow);
        held.forEach(update => results.set(update.ref, answer.errors.get(update.ref)));
        held.forEach(runBranch);
      }
    }
    await Promise.all(tasks);
    // From where the code is stored: the push before it is Git's and the network's.
    const ended = Date.now(), took = ran.take(), run = took.runs[0] ?? earlier?.run;
    const made = context.calls?.log("POST git-receive-pack", { stored: stored - received });
    // First: a `ci push` that has it shows its own end.
    if (made && context.tellCalls) progress(`${callsLine}${JSON.stringify({ ...made, answered: stored, calls: made.calls.slice(0, 200), ended,
      ran: { ...took, steps: took.steps.slice(0, 300) }, ...(notes.length ? { notes } : {}), ...(context.last.length ? { last: context.last } : {}), ...(earlier && !took.runs.length ? { earlier: earlier.run, ...(earlier.sameFiles ? { commit: earlier.commit } : {}) } : {}) } satisfies RequestCalls)}`);
    if (checked && !context.last.length) progress(`CI ${((ended - stored) / 1000).toFixed(1)} s · ci profile${run ? ` ${run}` : ""}`);
    // How to go on: a `ci push` prints it after its own end.
    [...failed, ...(context.tellCalls ? [] : context.last)].forEach(progress);
  };
  const reportBody = () => report(unpack, updates.map(({ ref }) => ({ ref, ...(results.get(ref) ? { error: results.get(ref)! } : {}) })));

  if (!sideBand) {
    // No progress channel: the answer still waits for the checks.
    await finish(line => console.info("[git]", repo, line));
    return new Response(reportBody(), { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
  }
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const quiet = keepalive(line => controller.enqueue(band(2, encoder.encode(`effect-ci: ${line}\n`), sideBand)), keepaliveEvery, () => Date.now(), () => [...doing].map(what => what()).find(Boolean));
      try { await finish(quiet.progress); }
      finally {
        quiet.stop();
        controller.enqueue(concat(band(1, reportBody(), sideBand), flush));
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
}

/** How long the push stream may stay silent. Networks idle out quiet connections
 * (GitHub's hosted runners sit behind a ~4 minute NAT timeout), and git sees a reset. */
export const keepaliveEvery = 30_000;

/** Progress that says "still running" whenever nothing else was said for `every` ms. */
export const keepalive = (write: (line: string) => void, every = keepaliveEvery, now = () => Date.now(), doing: () => string | undefined = () => undefined) => {
  const started = now();
  let last = started;
  const progress = (line: string) => { last = now(); write(line); };
  const timer = setInterval(() => {
    if (now() - last < every) return;
    const seconds = Math.round((now() - started) / 1000);
    progress(doing() ?? `still running (${seconds >= 60 ? `${Math.floor(seconds / 60)}m${seconds % 60 ? `${seconds % 60}s` : ""}` : `${seconds}s`})`);
  }, Math.max(1, Math.floor(every / 3)));
  return { progress, stop: () => clearInterval(timer) };
};

/** The default branch moves only to a commit that passed, through its merge queue.
 * The push waits for its place in line; the queue may land it as a rebased commit.
 * Returns the rejection, or undefined when it landed. */
/** A host deployed seconds ago can answer its first Durable Object or Workflow calls with the
 * runtime's "internal error; reference = …": call again. enqueue is idempotent per commit and
 * poll only reads, so a repeat is safe. */
export async function retryInternal<A>(call: () => Promise<A>, baseMs = 500, attempts = 5,
  again = (error: unknown) => /internal error/i.test(String(error))): Promise<A> {
  for (let attempt = 1; ; attempt++) {
    try { return await call(); }
    catch (error) {
      if (attempt >= attempts || !again(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(baseMs, 500) * 2 ** (attempt - 1)));
    }
  }
}

async function gate(context: GitHost & { readonly repo: string; readonly defaultBranch: string }, update: RefUpdate, parents: ReturnType<typeof pushedParents>,
  progress: (line: string) => void, queued: () => void, answered: (by: AnsweredBy) => void): Promise<string | undefined> {
  const { repo, defaultBranch: branch } = context;
  const short = (value: string) => value.slice(0, 7);
  // A commit right on top of the branch, as `ci merge` makes, says so itself.
  if (update.before !== zero && !(await parents)?.includes(update.before)) {
    using artifacts = await answering("repository", () => context.environment.ARTIFACTS.get(repo), unused => unused[Symbol.dispose]?.());
    const refused = await (context.calls ?? untimed).time("worker", "descends", () => descends(artifacts, update.after, update.before)).then(on => on ? undefined : `not a fast-forward of ${branch}`,
      error => { if (error instanceof MissingObject) return unreadable(branch, error.what); throw error; });
    if (refused) {
      await dropCandidate(context.environment, repo, branch, update.after);
      return refused;
    }
  }
  const queue = context.queue(repo, branch);
  const { id } = await (context.calls ?? untimed).time("worker", "queue.enqueue", () => retryInternal(() => queue.enqueue({ before: update.before, after: update.after }), context.pollMs, 5, () => true));
  queued();
  let seen = 0;
  let following: { readonly runId: string; readonly stop: AbortController; readonly done: Promise<unknown> } | undefined;
  for (;;) {
    // It waits there. A deploy restarts the Object under it, so any error is worth another call: it only reads.
    const status = await retryInternal(() => queue.poll(id, seen, { following: following?.runId, ms: context.pollMs ?? 2000 }), context.pollMs, 5, () => true);
    // The run it follows failed: let the follower print what failed (the run's error) before the
    // queue says so. A busy run's events never go quiet, so the queue often hears it first.
    if (following && status.done && "error" in status.done && status.done.runId === following.runId) await following.done;
    // One that passed lands within the second: its last lines come first, if they come soon.
    if (following && status.done && "landed" in status.done) await Promise.race([following.done, new Promise(resolve => setTimeout(resolve, Math.min(500, context.pollMs ?? 500)))]);
    // The run that decides this push: a rebuild behind a failed entry starts another. The old one's last lines come
    // before the queue's about the new one, or they read as the new one's.
    const other = status.runId && status.runId !== following?.runId || status.done;
    if (other) {
      following?.stop.abort();
      await following?.done;
      following = undefined;
    }
    status.lines.forEach(line => progress(line));
    seen = status.seen;
    if (other && status.runId && !status.done) {
      const stop = new AbortController();
      following = { runId: status.runId, stop, done: follow(context, status.runId, progress, `${branch} ${short(update.after)}`, { branch, commit: update.after, protected: true }, undefined, stop.signal).catch(() => undefined) };
    }
    if (status.done) {
      if ("landed" in status.done) {
        const landed = status.done.landed;
        if (landed !== update.after) progress(`${short(update.after)} landed as ${landed}; git fetch to see it`);
        // Then the branch's own run of it: what only runs there (a deploy, its approvals) shows on this
        // push, and `effect-ci push` asks its approvals. The branch already moved: its outcome is reported,
        // never a rejection.
        const main = landedRunId(repo, branch, landed);
        if (status.done.by) answered(status.done.by);
        if (!status.done.answered && await mayExist(context.workflow, main)) {
          const outcome = await follow(context, main, progress, `${short(landed)} on ${branch}`, { branch, commit: landed, protected: true }, context.unwatched ? {} : undefined, undefined, async () => await context.waiting?.(repo, branch, main) ?? [])
            .catch(error => progress(`✗ ${short(landed)} on ${branch}: couldn't follow its run: ${String(error).slice(0, 120)}`));
          if (outcome === "failed") progress(`${branch} stays at ${short(landed)}: this landed, and its checks failed`);
        }
        return undefined;
      }
      return status.done.runId ? `${status.done.error} (${context.runUrl(status.done.runId)})` : status.done.error;
    }
  }
}

/** Stream a run's output on Git's progress channel until it ends, or with `leave` until it only waits for a person. */
async function follow(context: GitHost, instanceId: string, progress: (line: string) => void, label: string, of: { readonly branch: string; readonly commit: string; readonly protected: boolean },
  leave?: { readonly ms?: number }, signal?: AbortSignal, waiting?: () => Promise<ReadonlyArray<string>>) {
  progress(`${label}: run ${context.runUrl(instanceId)}`);
  context.ran?.follow(instanceId);
  let cursor: number | undefined;
  const asked = new Set<string>();
  /** The requests nobody answered yet, by id. */
  const requests = new Map<string, PushApproval>();
  /** With `leave`: each step's last request, shown at the end if nobody answered it. */
  const open = new Map<string, PushApproval>();
  const askedOf = (approval: PushApproval): CIInternal.Asked => ({ commit: of.commit, ...(of.protected ? {} : { branch: of.branch }), code: CIInternal.questionCode(instanceId, approval.requestId) });
  let heard = Date.now();
  const left = () => leave && Date.now() - heard >= (leave.ms ?? quietMs) ? (context.ran?.waiting(instanceId) ?? []).flatMap(step => open.get(step) ?? []) : [];
  // An error's lines already shown: a check's error comes again in the run's (#839).
  const shown = new Set<string>();
  /** The checks that failed the run, in the order they ended. */
  const failures = new Set<string>();
  /** The ones that said why, so the run's own error (the first of them) adds nothing. */
  const explained = new Set<string>();
  /** The machine the last check that said so had. */
  let on: string | undefined;
  /** What broke first in each: said again at the end, as an agent often reads only a push's last lines. */
  const first = new Map<string, string>();
  const failedLines = () => [...first].slice(0, 10).map(([check, line]) => `  ${check}: ${line}`);
  const errorsOf = (event: RunEvent) => eventLines(event).filter(line => !shown.has(line) && (shown.add(line), true));
  const quietMs = context.pollMs ?? 2000;
  // Asked once each time the run goes quiet after an event, not on a timer.
  let news = true;
  using waits = containerWaits(progress, context.containerWaitMs);
  using image = imageProgress(progress, context.containerWaitMs);
  context.doing?.add(image.still);
  /** How the run ended, once its events say so. */
  let ended: RunEvent | undefined;
  /** Its questions, and their answers. */
  const questions: RunEvent[] = [];
  /** How many times in a row the run itself couldn't be asked: neither a pass, nor known to have failed. */
  let silent = 0;
  const ask = async () => {
    const state = ended ? ended.type!.slice("workflow_".length) : await runState(context.workflow, instanceId).catch(() => undefined);
    silent = state === undefined || state === "unknown" ? silent + 1 : 0;
    return state;
  };
  const over = (state: string | undefined) => outcomeOf(state) !== "running" || silent > 5;
  /** The run is over, and the stream that told what it did stayed quiet since. */
  let toldAll = false;
  /** Print the run's events after `cursor`. Live Workflows' event stream does not end when the run does: its last
   * event ends the reading, and whenever it is quiet for `ms` `stop` decides whether to go on. Returns how many it read. */
  const read = async (stop: () => Promise<boolean>, ms = quietMs): Promise<number> => {
    const response = await context.events(instanceId, cursor).catch(() => undefined);
    if (!response?.ok || !response.body) return -1;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const cancel = () => void reader.cancel().catch(() => undefined);
    signal?.addEventListener("abort", cancel);
    // Stopped while the request was on its way: the listener came too late to hear it.
    if (signal?.aborted) cancel();
    let buffer = "", count = 0;
    // A stopped run takes its stream with it. How the run ended is asked of the run, never read from that.
    const chunk = () => reader.read().catch(() => ({ done: true as const, value: undefined }));
    let next = chunk();
    for (;;) {
      const quiet = Symbol("quiet");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([next, new Promise<typeof quiet>(resolve => { timer = setTimeout(() => resolve(quiet), ms); })]);
      clearTimeout(timer);
      if (result === quiet) {
        const asks = left().length;
        if (asks || await stop()) {
          // A stream with news says itself that its run is over, a moment later (github-cloudflare's worker.ts). Another one,
          // from here on, would have no news and never say it.
          if (!asks && count && !toldAll) { toldAll = true; ms = quietMs; continue; }
          cancel(); count++; break;
        }
        if (news) for (const line of await waiting?.().catch(() => []) ?? []) if (!shown.has(line)) { shown.add(line); progress(line); }
        news = false;
        continue;
      }
      next = chunk();
      const { done, value } = result;
      buffer += value ?? "";
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        count++;
        news = true;
        heard = Date.now();
        let event: RunEvent & { eventId?: number };
        try { event = JSON.parse(line); } catch { continue; }
        if (typeof event.eventId === "number") cursor = event.eventId;
        waits.saw(event);
        image.saw(event as Parameters<typeof image.saw>[0]);
        context.ran?.saw(instanceId, event);
        if (/^workflow_(completed|errored|terminated)$/.test(event.type ?? "")) ended = event;
        if (typeof event.stepName === "string" && event.stepName.startsWith("approval:")) questions.push(event);
        const end = checkEndOf(event);
        if (end) {
          if (end.result === "failed" && !end.optional) failures.add(end.check);
          if (end.failure || end.rejected) explained.add(end.check);
          const broke = end.optional ? undefined : firstError(end.failure?.lines ?? []);
          if (broke) first.set(end.check, broke);
          for (const text of checkEndLines(end)) progress(text);
          // Most checks of a push have the same machine: said where it is another one.
          const machine = machineIn(end.spans);
          if (machine && machine !== on) progress(`  on ${on = machine}`);
          continue;
        }
        // How a run failed comes at its end, unless its checks said it.
        if (event === ended) continue;
        for (const text of event.error ? errorsOf(event) : eventLines(event)) {
          // Each check runs in a Container of its own and says it there: once is enough for a push.
          if (text.includes(CIInternal.tracerCannotStart)) { if (shown.has(CIInternal.tracerCannotStart)) continue; shown.add(CIInternal.tracerCannotStart); }
          progress(text);
        }
        const approval = pushApprovalOf(event, context.runUrl(instanceId)), answered = answeredOf(event), request = answered && requests.get(answered.requestId);
        if (request) {
          requests.delete(request.requestId);
          const said = answered.decision === "approved" ? CIInternal.answeredLine(request.title, answered.actor) : undefined;
          // `ci push` closes its prompt, and says it unless its own terminal gave the answer.
          if (context.tellCalls) progress(`${CIInternal.pushAnsweredMarker}${JSON.stringify({ url: request.url, ...(said ? { said } : {}) })}`);
          else if (said) progress(said);
        }
        if (approval && !asked.has(approval.requestId)) {
          asked.add(approval.requestId);
          requests.set(approval.requestId, approval);
          if (leave) open.set(approval.stepId, approval);
          else for (const text of approvalLines(approval, askedOf(approval), context.tellCalls)) progress(text);
        }
      }
      if (ended) cancel();
      // It broke off: what it hadn't told yet is read from another one.
      if (done && !ended) toldAll = false;
      if (done || ended) break;
    }
    signal?.removeEventListener("abort", cancel);
    return count;
  };
  for (let attempt = 0; attempt < 400 && !signal?.aborted; attempt++) {
    const state = await ask(), outcome = ended ? ended.type === "workflow_completed" ? "passed" : "failed" : outcomeOf(state);
    if (signal?.aborted || silent > 5) break;
    if (outcome !== "running") {
      waits.stop();
      image.stop();
      // Whatever the run said that this push hasn't shown yet: all of it, when the run ended
      // before the push got to follow it (a busy host).
      // Right after a run's end, its first event can take more than 2 s.
      if (!ended && !toldAll) await read(async () => true, 5 * quietMs);
      if (state === "terminated") {
        context.ran?.saw(instanceId, { type: "workflow_terminated", timestamp: Date.now() });
        const open = CIInternal.runQuestions(questions).filter(({ answeredAt }) => answeredAt === undefined);
        for (const { stepId } of open) progress(`${stepId} was not approved: its run was stopped`);
        if (!open.length) progress("its run was stopped before it ended");
      }
      // A failed run: its error carries the failed command's output tail, which the event stream may not have sent.
      let superseded: string | undefined;
      if (outcome === "failed") {
        const status = ended?.error ? ended : await context.workflow.get(instanceId).then(instance => instance.status()).catch(() => undefined);
        const message = (status as { error?: { message?: unknown } } | undefined)?.error?.message;
        superseded = supersededBy(message);
        const said = failures.size > 0 && [...failures].every(check => explained.has(check));
        if (typeof message === "string" && !said) for (const line of errorsOf({ error: { message } })) progress(line);
      }
      const newer = outcome === "passed" ? replacedBy(ended?.output ?? await context.workflow.get(instanceId).then(instance => instance.status()).then(status => status.output, () => undefined)) : undefined;
      progress(newer ? `↷ ${label}: replaced by ${newer.commit.slice(0, 7)}, which landed later: ${context.runUrl(newer.run)}` : superseded ? `↷ ${label}: superseded by ${superseded}` : outcome === "passed" ? `✓ ${label}: checks passed` : `✗ ${label}: checks failed${failures.size ? `: ${[...failures].join(", ")}` : ""}`);
      if (outcome === "failed" && !superseded) for (const line of failedLines()) progress(line);
      return outcome;
    }
    const asks = left();
    if (leave && asks.length) {
      waits.stop();
      // Whatever the answer, that run fails.
      if (failures.size) for (const line of [`✗ ${label}: checks failed: ${[...failures].join(", ")}`, ...failedLines()]) progress(line);
      // `ci push` lists what its runs asked.
      if (context.tellCalls) for (const approval of asks) progress(`${CIInternal.pushApprovalMarker}${JSON.stringify({ ...approval, asked: askedOf(approval), left: true })}`);
      context.last?.push(...leavingLines(asks.map(approval => ({ approval, asked: askedOf(approval) })), of));
      return "waiting" as const;
    }
    const count = await read(async () => over(await ask()));
    // A stream with nothing new yet: wait before asking again.
    if (count <= 0 && !signal?.aborted) await new Promise(resolve => setTimeout(resolve, quietMs));
  }
  if (!signal?.aborted) progress(`✗ ${label}: couldn't ask its run how it ended, so this isn't a pass: ${context.runUrl(instanceId)}`);
  return "running" as const;
}

/** Says once that a Container is still starting after `ms`: until then a push only shows silence.
 * Containers that wait together share a line. Nothing here tells why one is slow, so it doesn't guess. */
export const containerWaits = (progress: (line: string) => void, ms = 2000) => {
  const waiting = new Map<string, { readonly check: string; readonly since: number; said: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const say = () => {
    timer = undefined;
    const late = [...waiting.values()].filter(wait => !wait.said && Date.now() - wait.since >= ms);
    if (late.length) {
      for (const wait of late) wait.said = true;
      const names = late.slice(0, 3).map(wait => wait.check).join(", ") + (late.length > 3 ? ` and ${late.length - 3} more` : "");
      progress(late.length === 1 ? `Container starting: ${names}` : `${late.length} Containers starting: ${names}`);
    }
    if ([...waiting.values()].some(wait => !wait.said)) wake();
  };
  // A little past the limit, so Containers that started together are said together.
  const wake = () => { timer ??= setTimeout(say, ms * 1.1); };
  const stop = () => { stopped = true; clearTimeout(timer); };
  return {
    saw(event: RunEvent) {
      if (stopped || typeof event.stepName !== "string") return;
      // `start:"<check>"-1`, after `<image>:` in a project's own image (packages/cloudflare's startFork).
      const name = event.stepName.match(/^(?:[^:["]+:)?start:("(?:[^"\\]|\\.)*")/)?.[1];
      if (!name) return;
      if (event.type === "step_started") {
        waiting.set(event.stepName, { check: JSON.parse(name), since: Date.now(), said: false });
        wake();
      } else if (event.type === "step_completed" || event.type === "step_errored") waiting.delete(event.stepName);
    },
    stop,
    [Symbol.dispose]: stop,
  };
};

/** The host's step that says how a check ended (standalone-worker.ts). */
export const checkEndStep = (check: string) => `check:${JSON.stringify(check)}`;

/** A check that ended, and for one that failed, why. Never `✗` first: `effect-ci push` fails on that, and an optional check may fail. */
export const checkEndLines = (end: CheckEnd): ReadonlyArray<string> => {
  const [first, ...more] = endLines(end), tasks = (end.spans ?? []).flatMap(({ task, start, end }) => task ? [{ ...task, start, took: end - start }] : []).sort((a, b) => a.start - b.start);
  if (!tasks.length || end.result === "reused") return [first!, ...more, ...noteLines(end.notes)];
  const marks = { passed: "✓", failed: "×", reused: "⚡", "not run": "–" }, hidden = tasks[0]!.of - tasks.length;
  return [first!, ...tasks.map(({ id, result, took }) => `  ${marks[result]} ${id.replace(/[\r\n]+/g, " ")}${result === "not run" ? ": not run" : `: ${result === "reused" ? "reused" : result === "failed" ? "failed" : "ran"}, ${(took / 1000).toFixed(1)} s`}`),
    ...(hidden > 0 ? [`  and ${hidden} more tasks: their results are in the run's output`] : []), ...more, ...noteLines(end.notes)];
};
const endLines = ({ check, result, optional, dependencies, why, commit, failure, because, rejected, debug }: CheckEnd): ReadonlyArray<string> => {
  const mark = result === "failed" ? "×" : result === "cancelled" ? "↷" : "✓";
  const about = result === "cancelled" ? why
    : dependencies === "ready" ? "dependencies ready" : dependencies ? `dependencies installed${why ? `: ${why}` : ""}` : undefined;
  const ran = result !== "cancelled" && because ? whyRan(because) : undefined;
  const one = (line: string) => line.replace(/[\r\n]+/g, " ");
  if (result === "reused") return [reusedLine({ check, commit, why })];
  if (rejected) return [one(`${mark} ${check}: ${rejected}`)];
  if (result !== "failed") return [one(`${mark} ${check}: ${[result === "passed" ? "ran" : result, ran, about].filter(Boolean).join(", ")}`)];
  const how = [...(optional ? ["optional"] : []), ...(failure ? [failure.exitCode === undefined ? "no exit code" : `exit ${failure.exitCode}`] : [])];
  return [one(`${mark} ${check}: failed${how.length ? ` (${how.join(", ")})` : ""}${ran ? `, ${ran}` : ""}`),
    ...(failure ? [...(failure.lines.length ? failure.lines : ["It printed nothing."]), `Everything it prints: ci run ${failure.target}`, ...(debug ? [`look inside: ${debug.command}`] : [])] : []),
    ...(about ? [about] : [])].map((line, index) => index ? `  ${one(line)}` : line);
};

/** What the pusher reads: the request and where to see and answer it, then the line `effect-ci push` answers it from.
 * `effect-ci push` asks in a terminal and says itself how else to answer (`asks`); a plain `git push` can't ask. */
export const approvalLines = (approval: PushApproval, asked?: CIInternal.Asked, asks = false): string[] => [
  `⏸ Approval requested: ${approval.title}`,
  ...approval.summary.split(/\r?\n|\r/).filter(line => line.trim()).map(line => `  ${line}`),
  `  Run: ${approval.runUrl}`,
  ...(asks ? [`${CIInternal.pushApprovalMarker}${JSON.stringify({ ...approval, ...(asked ? { asked } : {}) })}`] : asked ? CIInternal.answerLines(asked).map(line => `  ${line}`) : []),
];

/** The last lines of a push that leaves its run to a person. The very last ones say all it takes to go on: their
 * reader, mostly an agent, may see no others (`git push | tail -5`). */
export const leavingLines = (approvals: ReadonlyArray<{ readonly approval: PushApproval; readonly asked: CIInternal.Asked }>, { branch, commit }: { readonly branch: string; readonly commit: string }): string[] => [
  ...approvals.flatMap(({ approval }) => approvalLines(approval)),
  `🤖 ${commit.slice(0, 7)} is on ${branch}. Its run waits up to 7 days for a person: ask them ${approvals.map(({ approval }) => JSON.stringify(approval.title)).join(" and ")}, and don't answer for them.`,
  ...approvals.map(({ approval, asked }) => `   Only after their yes${approvals.length > 1 ? ` to ${JSON.stringify(approval.title)}` : ""}: ${CIInternal.answerCommand("approve", asked)}   (their no: ${CIInternal.answerCommand("reject", asked)})`),
];

/** What `effect-ci push` prints for a step: its command output. */
export const eventLines = (event: RunEvent): string[] => {
  // A failed step or run: its error is what the pusher needs to read.
  if (typeof event.error?.message === "string" && event.error.message.trim()) {
    // Not a failure, and its check's own line says so.
    if (supersededBy(event.error.message)) return [];
    // A step that stopped to report an approval request: the host asks it next, so it is no failure.
    // The run's own error (no event type) still shows, should the host fail to ask.
    if (event.type && event.error.message.split("\n").some(line => line.startsWith(CIInternal.approvalRequestMarker))) return [];
    return errorLines(event.error.message);
  }
  if (event.type !== "step_completed") return [];
  let value = event.output;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { /* plain text */ } }
  const output = value && typeof value === "object" ? value as { stdout?: unknown; stderr?: unknown; data?: { notice?: unknown } | null } : undefined;
  // A host step's own notice (`project workflow` that planned in a Container, and why).
  return [output?.stdout, output?.stderr, output?.data?.notice].filter((text): text is string => typeof text === "string" && text.trim() !== "")
    .flatMap(text => text.trimEnd().split("\n")).filter(line => !installChatter(line));
};

