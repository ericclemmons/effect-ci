// A GitHub repository connected to this host (`ci connect github`). The host has its own GitHub App, which
// `ci connect github` made for it and keeps in the Worker secret EFFECT_CI_GITHUB_APP. GitHub sends each push to
// `POST /events/github/webhook`. The host copies the pushed commit from GitHub into its own repository of the same name,
// as `git push` to the host would: the same run, reuse, gate and merge queue. It tells GitHub how it went as a commit status
// ("Effect CI") that links to the run's page. It is the Actions bridge (`effect-ci push` in a job) without the job.
import { createAppJwt, verifyWebhookSignature } from "../../../packages/github/src/app.ts";
import { pkt, readPkts } from "./git-endpoint.ts";

/** What `ci connect github` wrote: the App GitHub made from the host's manifest. */
export interface GitHubApp {
  readonly id: number;
  readonly slug: string;
  readonly privateKey: string;
  readonly webhookSecret: string;
}

export const githubAppOf = (value: string | undefined): GitHubApp | undefined => {
  if (!value) return undefined;
  try {
    const app = JSON.parse(value) as Partial<GitHubApp>;
    return typeof app.id === "number" && typeof app.slug === "string" && typeof app.privateKey === "string" && typeof app.webhookSecret === "string"
      ? app as GitHubApp : undefined;
  } catch { return undefined; }
};

export const githubWebhookPath = "/events/github/webhook";
export const statusContext = "Effect CI";
const zero = "0".repeat(40);

/** One push GitHub told the host about: enough to copy it and to report on it. */
export interface GitHubPush {
  readonly delivery: string;
  readonly installation: number;
  /** `owner/name`. */
  readonly repository: string;
  /** The host's repository: the same name, as `ci push` from a clone of it would use. */
  readonly repo: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly ref: string;
  readonly after: string;
}

const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

export type WebhookResult =
  | { readonly status: "push"; readonly push: GitHubPush }
  | { readonly status: "ignored"; readonly reason: string }
  | { readonly status: "rejected"; readonly code: 400 | 401 | 404; readonly reason: string };

/** A webhook from the host's own App: only a branch push that adds a commit becomes work. */
export const readWebhook = async (request: Request, app: GitHubApp | undefined): Promise<WebhookResult> => {
  if (!app) return { status: "rejected", code: 404, reason: "this host has no GitHub App: run ci connect github" };
  const body = await request.text();
  if (!await verifyWebhookSignature(app.webhookSecret, body, request.headers.get("x-hub-signature-256")))
    return { status: "rejected", code: 401, reason: "bad x-hub-signature-256" };
  const event = request.headers.get("x-github-event"), delivery = request.headers.get("x-github-delivery");
  if (event === "ping") return { status: "ignored", reason: "pong" };
  if (event !== "push") return { status: "ignored", reason: `${event ?? "an event"} starts nothing` };
  if (!delivery) return { status: "rejected", code: 400, reason: "no x-github-delivery" };
  let payload: Record<string, unknown>;
  try { payload = record(JSON.parse(body)); } catch { return { status: "rejected", code: 400, reason: "body is not JSON" }; }
  const repository = record(payload.repository), installation = record(payload.installation);
  const ref = text(payload.ref), after = text(payload.after), fullName = text(repository.full_name), name = text(repository.name);
  const cloneUrl = text(repository.clone_url), defaultBranch = text(repository.default_branch), id = installation.id;
  if (!ref || !after || !fullName || !name || !cloneUrl || !defaultBranch || typeof id !== "number")
    return { status: "rejected", code: 400, reason: "not a push from an installation" };
  if (!ref.startsWith("refs/heads/")) return { status: "ignored", reason: `${ref} is not a branch` };
  if (after === zero) return { status: "ignored", reason: `${ref.slice(11)} was deleted on GitHub; the host keeps its copy` };
  // The clone URL comes from a signed delivery, and only GitHub's own is fetched with the App's token.
  if (new URL(cloneUrl).origin !== "https://github.com") return { status: "rejected", code: 400, reason: "clone_url is not on github.com" };
  return { status: "push", push: { delivery, installation: id, repository: fullName, repo: name, cloneUrl, defaultBranch, ref, after } };
};

const githubHeaders = (token: string) => ({
  accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "effect-ci", "x-github-api-version": "2022-11-28",
});

/** A token for this one repository, to read its code and write its commit statuses. Nothing else. */
export const repositoryToken = async (app: GitHubApp, push: Pick<GitHubPush, "installation" | "repo">, call: typeof fetch = fetch): Promise<string> => {
  const jwt = await createAppJwt({ appId: String(app.id), privateKey: app.privateKey });
  const response = await call(`https://api.github.com/app/installations/${push.installation}/access_tokens`, {
    method: "POST", headers: { ...githubHeaders(jwt), "content-type": "application/json" },
    body: JSON.stringify({ repositories: [push.repo], permissions: { contents: "read", statuses: "write" } }),
  });
  if (!response.ok) throw Error(`GitHub gave no token for ${push.repo} (HTTP ${response.status})`);
  return (await response.json() as { token: string }).token;
};

const encoder = new TextEncoder(), decoder = new TextDecoder();
const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => (out.set(part, offset), offset + part.length), 0);
  return out;
};
const delim = encoder.encode("0001"), flush = encoder.encode("0000");

/** The pack of `want` and what it needs, minus what `haves` already have: Git's protocol v2 `fetch`, as `git fetch` asks it. */
export const fetchPack = async (cloneUrl: string, token: string | undefined, want: string, haves: ReadonlyArray<string>, call: typeof fetch = fetch): Promise<Uint8Array> => {
  const body = concat([pkt("command=fetch\n"), pkt("agent=effect-ci\n"), delim, pkt("ofs-delta\n"), pkt("no-progress\n"),
    pkt(`want ${want}\n`), ...haves.map(have => pkt(`have ${have}\n`)), pkt("done\n"), flush]);
  const response = await call(`${cloneUrl.replace(/\/$/, "")}/git-upload-pack`, { method: "POST", body, headers: {
    "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result", "git-protocol": "version=2",
    ...(token ? { authorization: `Basic ${btoa(`x-access-token:${token}`)}` } : {}) } });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok) throw Error(`GitHub refused the fetch of ${want.slice(0, 7)} (HTTP ${response.status}): ${decoder.decode(bytes.subarray(0, 200))}`);
  // Sections up to `packfile`, then the pack on band 1.
  let offset = 0;
  for (;;) {
    const { lines, end } = readPkts(bytes, offset);
    const at = lines.findIndex(line => decoder.decode(line) === "packfile\n");
    if (at < 0) {
      const said = lines.map(line => decoder.decode(line)).find(line => line.startsWith("ERR "));
      if (said || end >= bytes.length || end === offset) throw Error(`GitHub sent no pack for ${want.slice(0, 7)}${said ? `: ${said.trim()}` : ""}`);
      offset = end;
      continue;
    }
    const pack: Uint8Array[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line[0] === 1) pack.push(line.subarray(1));
      else if (line[0] === 3) throw Error(`GitHub: ${decoder.decode(line.subarray(1)).trim()}`);
    }
    return concat(pack);
  }
};

/** What the host's receive-pack advertised: each ref's commit. */
export const advertisedRefs = (bytes: Uint8Array): Map<string, string> => {
  const refs = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const { lines, end } = readPkts(bytes, offset);
    for (const line of lines) {
      const [sha, ref] = decoder.decode(line).split("\0")[0]!.trim().split(" ");
      if (sha && ref && /^[0-9a-f]{40}$/.test(sha) && sha !== zero) refs.set(ref, sha);
    }
    if (end === offset) break;
    offset = end;
  }
  return refs;
};

export interface PushOutcome {
  readonly state: "pending" | "success" | "failure" | "error";
  readonly description: string;
  readonly url?: string;
}

/** What the push said, as `ci push` reads it: a `✗` line, or a ref storage refused, fails it. */
export const outcomeOf = (lines: ReadonlyArray<string>, report: { readonly ok: boolean; readonly reason?: string }): PushOutcome => {
  const url = lines.map(line => /https?:\/\/\S+\/runs\/[^\s):]+/.exec(line)?.[0]).find(Boolean);
  const verdicts = lines.filter(line => /^[✓✗⚡↷]/.test(line));
  const failed = lines.find(line => line.startsWith("✗"));
  // The link is the status's own: `✓ feature 1a2b3c4: checks passed`, not the address after it.
  const description = (failed ?? verdicts.at(-1) ?? (report.ok ? "checks passed" : `refused: ${report.reason ?? "no reason given"}`))
    .replace(/:?\s*https?:\/\/\S+$/, "").slice(0, 140);
  return { state: !report.ok || failed ? "failure" : "success", description, ...(url ? { url } : {}) };
};

/** Reads a receive-pack answer with side-band: each progress line as it comes, then the report. */
const readPush = async (response: Response, said: (line: string) => void) => {
  let buffer: Uint8Array = new Uint8Array(), partial = "";
  const report: string[] = [], lines: string[] = [];
  const reader = response.body!.getReader();
  const take = (bytes: Uint8Array) => {
    for (let offset = 0; ;) {
      if (bytes.length - offset < 4) return bytes.subarray(offset);
      const length = Number.parseInt(decoder.decode(bytes.subarray(offset, offset + 4)), 16);
      if (length === 0) { offset += 4; continue; }
      if (!Number.isFinite(length) || bytes.length - offset < length) return bytes.subarray(offset);
      const line = bytes.subarray(offset + 4, offset + length);
      offset += length;
      if (line[0] === 1) report.push(...readPkts(line.subarray(1)).lines.map(item => decoder.decode(item)));
      else if (line[0] === 2) {
        const chunks = (partial + decoder.decode(line.subarray(1))).split(/[\r\n]/);
        partial = chunks.pop() ?? "";
        for (const chunk of chunks) {
          const clean = chunk.replace(/^effect-ci: /, "").trim();
          if (clean) { lines.push(clean); said(clean); }
        }
      } else if (line[0] === 3) report.push(`ng stream ${decoder.decode(line.subarray(1)).trim()}`);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer = take(concat([buffer, value]));
  }
  if (!report.length) return { lines, report: { ok: false, reason: "the host sent no report" } };
  const failed = report.find(line => line.startsWith("ng ") || line.startsWith("unpack ") && line.trim() !== "unpack ok");
  return { lines, report: failed ? { ok: false, reason: failed.replace(/^(ng \S+|unpack) /, "").trim() } : { ok: true } };
};

export interface Mirror {
  /** The host's Git endpoint, as `git` reaches it: a request to `/git/<repo>.git/…`. */
  readonly host: (request: Request) => Promise<Response>;
  readonly origin: string;
  /** github.com, and api.github.com for the statuses. */
  readonly fetch?: typeof fetch;
}

/** Copies one GitHub push into the host, and reports how its run went on GitHub as the commit's "Effect CI" status. */
export const mirrorPush = async (app: GitHubApp, push: GitHubPush, mirror: Mirror, token?: string): Promise<PushOutcome> => {
  const call = mirror.fetch ?? fetch;
  const given = token ?? await repositoryToken(app, push, call);
  let told: string | undefined;
  const status = async (outcome: PushOutcome) => {
    const key = JSON.stringify(outcome);
    if (key === told) return;
    told = key;
    const response = await call(`https://api.github.com/repos/${push.repository}/statuses/${push.after}`, {
      method: "POST", headers: { ...githubHeaders(given), "content-type": "application/json" },
      body: JSON.stringify({ state: outcome.state, context: statusContext,
        description: outcome.description, target_url: outcome.url ?? mirror.origin }),
    }).catch((error: unknown) => ({ ok: false, status: String(error) }) as const);
    if (!response.ok) console.error("[github] status not written", { repository: push.repository, status: response.status });
  };
  const pending = (description: string, url?: string) => status({ state: "pending", description, ...(url ? { url } : {}) });
  const git = `${mirror.origin}/git/${push.repo}.git`;
  try {
    await pending("copying the commit to Effect CI");
    const advertised = await mirror.host(new Request(`${git}/info/refs?service=git-receive-pack`));
    if (!advertised.ok) throw Error(`the host's repository ${push.repo} answered HTTP ${advertised.status}`);
    const refs = advertisedRefs(new Uint8Array(await advertised.arrayBuffer()));
    const before = refs.get(push.ref) ?? zero;
    if (before === push.after) return { state: "success", description: "the host has this commit already" };
    // What the host has, newest first: GitHub sends only what is missing. A commit GitHub doesn't know is skipped there.
    const haves = [...new Set([refs.get(push.ref), refs.get(`refs/heads/${push.defaultBranch}`), ...refs.values()].filter((sha): sha is string => !!sha))].slice(0, 32);
    const pack = await fetchPack(push.cloneUrl, given, push.after, haves, call);
    const body = concat([pkt(`${before} ${push.after} ${push.ref}\0 report-status side-band-64k ofs-delta agent=effect-ci-github\n`), flush, pack]);
    const answer = await mirror.host(new Request(`${git}/git-receive-pack`, { method: "POST", body, headers: {
      "content-type": "application/x-git-receive-pack-request", "effect-ci-default-branch": push.defaultBranch } }));
    if (!answer.ok || !answer.body) throw Error(`the host refused the push (HTTP ${answer.status})`);
    let url: string | undefined, running: Promise<void> | undefined;
    const { lines, report } = await readPush(answer, line => {
      const found = /https?:\/\/\S+\/runs\/[^\s):]+/.exec(line)?.[0];
      if (found && !url) running = pending("checks are running", url = found);
    });
    // GitHub shows the status written last: the result never goes before "running".
    await running;
    const outcome = outcomeOf(lines, report);
    console.info("[github] push", { repository: push.repository, ref: push.ref, after: push.after, ...outcome });
    await status(outcome);
    return outcome;
  } catch (error) {
    const outcome: PushOutcome = { state: "error", description: `Effect CI couldn't copy the commit: ${String(error)}`.slice(0, 140) };
    console.error("[github] push failed", { repository: push.repository, ref: push.ref, error: String(error) });
    await status(outcome);
    return outcome;
  }
};
