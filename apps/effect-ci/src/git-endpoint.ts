// The host is the Git remote: `git push cloudflare main` and `effect-ci push` are
// the same thing. The host serves Git's smart HTTP at /git/<repo>.git, forwards it
// to its own Artifacts repository with tokens it mints (pushers never hold an
// Artifacts token), and streams each pushed commit's CI run back on Git's progress
// channel. The default branch is protected: its push is parked on a candidate ref
// and the branch moves only when the commit passed; otherwise Git reports
// `! [remote rejected] main -> main (<reason>)`.
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import { candidateRef, gateRun, dropCandidate, landGated, runOutcome, startArtifactsBranchRun,
  type ArtifactsEnvironment, type RunIndex } from "./artifacts-push.ts";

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
  let capabilities: string[] = [];
  const updates: RefUpdate[] = [];
  commands.lines.forEach((line, index) => {
    let text = decoder.decode(line).replace(/\n$/, "");
    if (index === 0 && text.includes("\0")) {
      const [command, caps] = text.split("\0") as [string, string];
      capabilities = caps.trim().split(" ").filter(Boolean);
      text = command;
    }
    const [before, after, ref] = text.split(" ");
    if (before && after && ref && sha.test(before) && sha.test(after)) updates.push({ before, after, ref });
  });
  // Push options (`git push -o`) follow the commands; Artifacts gets none.
  const pack = capabilities.includes("push-options") ? readPkts(body, commands.end).end : commands.end;
  return { updates, capabilities, pack: body.subarray(pack) };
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

export interface GitHost {
  readonly environment: ArtifactsEnvironment & { readonly ARTIFACTS: Artifacts };
  readonly workflow: Workflow<WorkflowParameters>;
  readonly index?: RunIndex;
  /** The run's NDJSON event stream from `cursor` (the host's own /runs/<id>/events). */
  readonly events: (instanceId: string, cursor?: number) => Promise<Response>;
  /** Where a person can follow a run. */
  readonly runUrl: (instanceId: string) => string;
}

const route = /^\/git\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git(\/info\/refs|\/git-upload-pack|\/git-receive-pack)$/;

export const isGitRoute = (pathname: string) => route.test(pathname);

/** GET info/refs and POST git-upload-pack / git-receive-pack for /git/<repo>.git. */
export async function gitEndpoint(request: Request, host: GitHost): Promise<Response> {
  const url = new URL(request.url);
  const [, repo, suffix] = url.pathname.match(route) ?? [];
  if (!repo || !suffix) return new Response("Use https://<host>/git/<repo>.git as the Git remote\n", { status: 404 });
  const service = suffix === "/info/refs" ? url.searchParams.get("service") : suffix.slice(1);
  if (service !== "git-upload-pack" && service !== "git-receive-pack" ||
      (suffix === "/info/refs") !== (request.method === "GET"))
    return new Response("Smart HTTP only (git-upload-pack, git-receive-pack)\n", { status: 400 });
  const binding = host.environment.ARTIFACTS;
  let repository: ArtifactsRepo;
  try { repository = await binding.get(repo); await repository.info(); }
  catch {
    if (service !== "git-receive-pack") return new Response(`Repository ${repo} not found\n`, { status: 404 });
    // The first push creates the repository; its default branch is the one protected.
    await binding.create(repo, { setDefaultBranch: "main" });
    repository = await binding.get(repo);
  }
  using artifacts = repository;
  const { remote, defaultBranch } = await artifacts.info();
  const token = await artifacts.createToken(service === "git-receive-pack" ? "write" : "read", 600);
  const upstream = (path: string, init: RequestInit) => fetch(`${remote}${path}`, { ...init,
    headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${token.plaintext}`, "git-protocol": request.headers.get("git-protocol") ?? "" } });
  const revoke = () => artifacts.revokeToken(token.plaintext).catch(() => false);
  if (suffix === "/info/refs") {
    const response = await upstream(`/info/refs?service=${service}`, { method: "GET" });
    const body = await response.arrayBuffer();
    await revoke();
    return new Response(body, { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? `application/x-${service}-advertisement`, "cache-control": "no-cache" } });
  }
  if (service === "git-upload-pack") {
    const response = await upstream("/git-upload-pack", { method: "POST", body: request.body,
      headers: { "content-type": "application/x-git-upload-pack-request", ...(request.headers.get("content-encoding") ? { "content-encoding": request.headers.get("content-encoding")! } : {}) },
      // @ts-expect-error duplex is required to stream a request body
      duplex: "half" });
    // Revoke once the pack has been sent.
    const body = response.body?.pipeThrough(new TransformStream({ flush: () => { void revoke(); } }));
    return new Response(body, { status: response.status, headers: { "content-type": "application/x-git-upload-pack-result", "cache-control": "no-cache" } });
  }
  return receivePack(new Uint8Array(await request.arrayBuffer()), { ...host, repo, remote, defaultBranch, upstream, revoke });
}

async function receivePack(body: Uint8Array, context: GitHost & {
  readonly repo: string; readonly remote: string; readonly defaultBranch: string;
  readonly upstream: (path: string, init: RequestInit) => Promise<Response>; readonly revoke: () => Promise<unknown>;
}): Promise<Response> {
  const { repo, defaultBranch } = context;
  const { updates, capabilities, pack } = parseReceivePack(body);
  const protectedRef = `refs/heads/${defaultBranch}`;
  const sideBand = capabilities.includes("side-band-64k") ? 65520 : capabilities.includes("side-band") ? 1000 : 0;
  const results = new Map<string, string | undefined>();
  // The default branch never moves here: its commit is parked until it passed.
  const forwarded: RefUpdate[] = [];
  const gated: RefUpdate[] = [];
  for (const update of updates) {
    if (update.ref !== protectedRef) forwarded.push(update);
    else if (update.after === zero) results.set(update.ref, `${defaultBranch} is protected: it cannot be deleted`);
    else { gated.push(update); forwarded.push({ before: zero, after: update.after, ref: candidateRef(update.after) }); }
  }
  let unpack = "ok";
  if (forwarded.length) {
    const caps = ["report-status", ...capabilities.filter(cap => /^(object-format=|agent=|quiet$|ofs-delta$)/.test(cap))];
    const commands = forwarded.map((update, index) => pkt(`${update.before} ${update.after} ${update.ref}${index === 0 ? `\0 ${caps.join(" ")}` : ""}\n`));
    const response = await context.upstream("/git-receive-pack", { method: "POST", body: concat(...commands, flush, pack),
      headers: { "content-type": "application/x-git-receive-pack-request", accept: "application/x-git-receive-pack-result" } });
    const answer = response.ok ? parseReport(new Uint8Array(await response.arrayBuffer())) : { unpack: `error HTTP ${response.status}`, status: new Map<string, string | undefined>() };
    unpack = answer.unpack;
    for (const update of forwarded) {
      const error = answer.status.has(update.ref) ? answer.status.get(update.ref) : (unpack === "ok" ? "no report from storage" : unpack);
      const candidate = gated.find(entry => candidateRef(entry.after) === update.ref);
      // A candidate ref left by an earlier push of the same commit is fine: its objects are here.
      if (candidate) { if (error && !/stale|exists|reject/.test(error)) results.set(candidate.ref, error); }
      else results.set(update.ref, error);
    }
  }
  await context.revoke();

  const finish = async (progress: (line: string) => void) => {
    const tasks: Promise<void>[] = [];
    // Pushed branches: start each commit's run and stream it; the branch already moved.
    for (const update of updates) {
      if (update.ref === protectedRef || !update.ref.startsWith("refs/heads/") || update.after === zero || results.get(update.ref)) continue;
      tasks.push((async () => {
        const run = await startArtifactsBranchRun(context.environment, context.workflow, context.index, repo, update.ref, update.after);
        if (!run) return;
        await follow(context, run.instanceId, progress, `${update.ref.slice(11)} ${update.after.slice(0, 7)}`, run.reused);
      })().catch(error => progress(`✗ could not start the run of ${update.after.slice(0, 7)}: ${String(error)}`)));
    }
    // The default branch: check first, then move it.
    for (const update of gated) {
      if (results.get(update.ref)) continue;
      tasks.push((async () => {
        results.set(update.ref, await gate(context, update, progress));
      })().catch(error => { results.set(update.ref, `effect-ci could not check it: ${String(error).slice(0, 120)}`); }));
    }
    await Promise.all(tasks);
  };
  const reportBody = () => report(unpack, updates.map(({ ref }) => ({ ref, ...(results.get(ref) ? { error: results.get(ref)! } : {}) })));

  if (!sideBand) {
    // No progress channel: the answer still waits for the checks.
    await finish(line => console.info("[git]", repo, line));
    return new Response(reportBody(), { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
  }
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const progress = (line: string) => controller.enqueue(band(2, encoder.encode(`effect-ci: ${line}\n`), sideBand));
      try { await finish(progress); }
      finally {
        controller.enqueue(concat(band(1, reportBody(), sideBand), flush));
        controller.close();
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
}

/** The default branch moves only to a commit that passed. Returns the rejection, or undefined when it moved. */
async function gate(context: GitHost & { readonly repo: string; readonly defaultBranch: string }, update: RefUpdate,
  progress: (line: string) => void): Promise<string | undefined> {
  const { repo, defaultBranch: branch } = context;
  const short = (value: string) => value.slice(0, 7);
  progress(`checking ${short(update.after)} before ${branch} moves (${branch} is at ${update.before === zero ? "nothing yet" : short(update.before)})`);
  const answer = await gateRun(context.environment, context.workflow, context.index, repo, branch, update.after, update.before);
  if (answer.kind === "already") { await dropCandidate(context.environment, repo, update.after); return undefined; }
  if (answer.kind === "moved") {
    await dropCandidate(context.environment, repo, update.after);
    return `${branch} is at ${short(answer.head)} now; fetch and push again`;
  }
  if (answer.kind === "not-fast-forward") {
    await dropCandidate(context.environment, repo, update.after);
    return `not a fast-forward of ${branch}`;
  }
  const passed = answer.state === "complete" ||
    await follow(context, answer.instanceId, progress, `${branch} ${short(update.after)}`, answer.reused) === "passed";
  if (!passed) {
    await dropCandidate(context.environment, repo, update.after);
    progress(`✗ ${branch} was not updated: ${short(update.after)} did not pass`);
    return `checks failed (${context.runUrl(answer.instanceId)})`;
  }
  const landed = await landGated(context.environment, context.index, repo, branch, update.before, update.after);
  if (landed === "moved") {
    await dropCandidate(context.environment, repo, update.after);
    progress(`✗ ${branch} moved while ${short(update.after)} was checked`);
    return `${branch} moved while checks ran; fetch, rebase and push again`;
  }
  if (landed !== "ok") return `storage refused the update: ${landed}`;
  progress(`✓ ${branch} → ${short(update.after)}${answer.reused ? " (these files already passed; nothing ran)" : ""}`);
  return undefined;
}

/** Stream a run's output on Git's progress channel until it ends. */
async function follow(context: GitHost, instanceId: string, progress: (line: string) => void, label: string, reused?: true) {
  progress(`${label}: ${reused ? "same files already passed in" : "run"} ${context.runUrl(instanceId)}`);
  let cursor: number | undefined;
  for (let attempt = 0; attempt < 400; attempt++) {
    const outcome = await runOutcome(context.workflow, instanceId);
    if (outcome !== "running") {
      progress(outcome === "passed" ? `✓ ${label}: checks passed` : `✗ ${label}: checks failed`);
      return outcome;
    }
    const response = await context.events(instanceId, cursor).catch(() => undefined);
    if (response?.ok && response.body) {
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        buffer += value ?? "";
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let event: { eventId?: number; type?: string; output?: unknown; error?: { message?: unknown } };
          try { event = JSON.parse(line); } catch { continue; }
          if (typeof event.eventId === "number") cursor = event.eventId;
          for (const text of eventLines(event)) progress(text);
        }
        if (done) break;
      }
    } else await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return "running" as const;
}

/** What `effect-ci push` prints for a step: its command output. */
const eventLines = (event: { type?: string; output?: unknown; error?: { message?: unknown } }): string[] => {
  // A failed step or run: its error is what the pusher needs to read.
  if (typeof event.error?.message === "string" && event.error.message.trim())
    return event.error.message.trim().split("\n").slice(-40);
  if (event.type !== "step_completed") return [];
  let value = event.output;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { /* plain text */ } }
  const output = value && typeof value === "object" ? value as { stdout?: unknown; stderr?: unknown } : undefined;
  return [output?.stdout, output?.stderr].filter((text): text is string => typeof text === "string" && text.trim() !== "")
    .flatMap(text => text.trimEnd().split("\n"));
};

