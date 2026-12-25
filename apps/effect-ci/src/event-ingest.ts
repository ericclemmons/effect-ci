import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci/github-cloudflare";
import { artifactsCheckoutRepository } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";
import { hostRunId, landedRunId, landedRunKey, refusedByBudget, runPhase, type ArtifactsEnvironment, type RunIndex } from "./artifacts-push.ts";
import { firstError } from "./failure-lines.ts";
import type { CheckEnd } from "./run-events.ts";

// Events that are not pushes: a flag going live, a Workers alert, a Slack reaction, any signed
// webhook. `POST /events/<repo>` with a body `{ "type": "flag_changed", … }`, signed with the
// host's EFFECT_CI_EVENTS_SECRET. The Worker routes it with no Container: it reads the landed
// default-branch head's workflow manifest (plan-manifest.ts), and starts a run only when one of its
// `CI.on({ … })` workflows has a handler for the event's tag. An unhandled event starts nothing.

/** The event names the endpoint accepts, and the `CI.Event` tag each becomes (packages/ci event.ts). */
export const eventTags = {
  flag_changed: "FlagChanged",
  workers_alert: "WorkersAlert",
  slack_reaction: "SlackReaction",
  webhook: "Webhook",
} as const;
export type EventName = keyof typeof eventTags;

/**
 * Which event tags the repository's workflows handle at `revision`: each exported workflow's
 * `CI.on({ … })` keys (plan-manifest.ts, from evaluating the landed ci.ts in a sandbox), or "all"
 * for a `CI.workflow`. Undefined when there is no manifest.
 */
export type EventRoutes = (repo: string, revision: string) => Promise<{ readonly on: Readonly<Record<string, ReadonlyArray<string> | "all">> } | { readonly refused: string }>;

/** Whether `on` routes `tag`. An event that is not a push never goes to a catch-all `CI.workflow` ("all"):
 * only a handler written for it runs, so push work never runs for a flag or an alert. */
export const handles = (on: Readonly<Record<string, ReadonlyArray<string> | "all">>, tag: string): boolean =>
  Object.values(on).some(tags => tags !== "all" && tags.includes(tag));

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");

/** `x-effect-ci-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, within 5 minutes of `now`. */
export const verifySignature = async (secret: string, header: string | null, body: string, now = Date.now()): Promise<boolean> => {
  const fields = Object.fromEntries((header ?? "").split(",").map(part => part.trim().split("=", 2) as [string, string]));
  const time = Number(fields.t);
  if (!secret || !Number.isSafeInteger(time) || !/^[0-9a-f]{64}$/.test(fields.v1 ?? "") || Math.abs(now / 1000 - time) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  // HMAC verify compares in constant time.
  const given = new Uint8Array(fields.v1!.match(/../g)!.map(byte => parseInt(byte, 16)));
  return crypto.subtle.verify("HMAC", key, given, new TextEncoder().encode(`${time}.${body}`));
};

export const signature = async (secret: string, body: string, now = Date.now()) => {
  const time = Math.floor(now / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `t=${time},v1=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${time}.${body}`)))}`;
};

export type IngestResult =
  | { readonly status: "started"; readonly instanceId: string; readonly tag: string; readonly revision: string }
  | { readonly status: "ignored"; readonly reason: string }
  | { readonly status: "rejected"; readonly code: 400 | 401 | 404; readonly reason: string };

export const isEventsRoute = (path: string) => /^\/events\/[A-Za-z0-9_.-]{1,100}(?:\/cloudflare)?$/.test(path);

/** An authenticated event, before routing: its endpoint name, fields and delivery ID. */
type Received = { readonly name: EventName; readonly fields: Record<string, unknown>; readonly delivery?: string };
type Rejected = Extract<IngestResult, { readonly status: "rejected" }>;
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" && value ? value : undefined;

/** The name in a list of one: an alert about several Workers names none of them as its own. */
const onlyName = (list: unknown, key: string) => Array.isArray(list) && list.length === 1 ? text(record(list[0])[key]) : undefined;

/** Equal in constant time: compares the two values' HMACs under a random key. */
const sameSecret = async (given: string | null, secret: string): Promise<boolean> => {
  if (!given) return false;
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]) as CryptoKey;
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(secret));
  return crypto.subtle.verify("HMAC", key, mac, new TextEncoder().encode(given));
};

/** `POST /events/<repo>`: `{ "type": "flag_changed", … }`, signed with `x-effect-ci-signature`. */
const signedEvent = async (request: Request, secret: string, body: string): Promise<Received | Rejected> => {
  if (!await verifySignature(secret, request.headers.get("x-effect-ci-signature"), body))
    return { status: "rejected", code: 401, reason: "bad or expired x-effect-ci-signature" };
  let payload: Record<string, unknown>;
  try { payload = record(JSON.parse(body)); } catch { return { status: "rejected", code: 400, reason: "body is not JSON" }; }
  const name = text(payload.type) ?? "";
  if (!(name in eventTags)) return { status: "rejected", code: 400, reason: `type must be one of ${Object.keys(eventTags).join(", ")}` };
  const { type: _type, delivery, ...fields } = payload;
  const id = request.headers.get("x-effect-ci-delivery") ?? text(delivery);
  return { name: name as EventName, fields, ...(id ? { delivery: id } : {}) };
};

/**
 * `POST /events/<repo>/cloudflare`: a Cloudflare Notifications generic webhook, such as a Workers
 * alert. Cloudflare sends the destination's secret (EFFECT_CI_EVENTS_SECRET) in `cf-webhook-auth`.
 * It becomes a `WorkersAlert`: `worker` is the script it names (the policy's name when it names none,
 * or several), `alert` its alert type.
 * One alert (`alert_correlation_id`) is one delivery, so a resent alert is the same run.
 */
const cloudflareAlert = async (request: Request, secret: string, body: string): Promise<Received | Rejected> => {
  if (!await sameSecret(request.headers.get("cf-webhook-auth"), secret))
    return { status: "rejected", code: 401, reason: "bad cf-webhook-auth" };
  let payload: Record<string, unknown>;
  try { payload = record(JSON.parse(body)); } catch { return { status: "rejected", code: 400, reason: "body is not JSON" }; }
  const data = record(payload.data);
  const worker = text(data.script_name) ?? text(data.scriptName) ?? text(data.worker) ?? text(data.service)
    ?? onlyName(data.scripts, "script_name") ?? onlyName(record(data.issue).services, "name") ?? text(payload.policy_name);
  const alert = text(payload.alert_type) ?? text(payload.name);
  // Cloudflare's "Test" button sends only { text }: accepted, routed nowhere.
  if (!worker || !alert) return { status: "rejected", code: 400, reason: "not a Cloudflare alert (no alert_type and worker)" };
  const url = text(data.dashboard_link) ?? text(data.url);
  const id = text(payload.alert_correlation_id);
  return { name: "workers_alert", fields: { worker, alert, ...(url ? { url } : {}), ...(text(payload.text) ? { text: payload.text } : {}) },
    ...(id ? { delivery: id } : {}) };
};

/**
 * `POST /events/<repo>` (or `/events/<repo>/cloudflare`). An authenticated event becomes a run of the repository's landed default-branch
 * head, with the event and no `ref`: no deploy token, no default-branch receipts or snapshot
 * (deploy-credentials.ts, check-receipts.ts). One delivery is one run: a retry is the same instance.
 */
export const ingestEvent = async (
  request: Request,
  environment: ArtifactsEnvironment & { readonly EFFECT_CI_EVENTS_SECRET?: string },
  workflow: Workflow<WorkflowParameters>,
  landed: (repo: string, branch: string, revision: string) => Promise<boolean>,
  routes: EventRoutes,
  index?: Pick<RunIndex, "budgetNotice">,
): Promise<IngestResult> => {
  const [repo = "", source] = new URL(request.url).pathname.slice("/events/".length).split("/");
  const secret = environment.EFFECT_CI_EVENTS_SECRET;
  if (!secret) return { status: "rejected", code: 404, reason: "this host has no EFFECT_CI_EVENTS_SECRET" };
  const body = await request.text();
  if (body.length > 64 * 1024) return { status: "rejected", code: 400, reason: "body over 64 KiB" };
  const received = await (source === "cloudflare" ? cloudflareAlert : signedEvent)(request, secret, body);
  if ("status" in received) return received;
  const { name } = received;
  const tag = eventTags[name];
  if (!environment.ARTIFACTS) return { status: "rejected", code: 404, reason: "no Artifacts binding" };
  let artifacts: ArtifactsRepo;
  try { artifacts = await environment.ARTIFACTS.get(repo); } catch { return { status: "rejected", code: 404, reason: `no repository ${repo}` }; }
  using _artifacts = artifacts;
  const { remote, defaultBranch } = await artifacts.info();
  if (!artifactsCheckoutRepository(remote)) return { status: "ignored", reason: "unsupported remote" };
  const [head] = await artifacts.log({ ref: defaultBranch, limit: 1 }).catch(() => []);
  if (!head) return { status: "ignored", reason: "no default branch" };
  // Only landed code handles events, as with schedules: a raw push the gate hasn't checked never does.
  if (!await landed(repo, defaultBranch, head.hash))
    return { status: "ignored", reason: `${defaultBranch} is at ${head.hash.slice(0, 7)}, which the host did not land` };
  const planned = await routes(repo, head.hash);
  if ("refused" in planned) return { status: "ignored", reason: `${defaultBranch}'s .agents/ci.ts can't be planned without a Container, so its ${tag} handlers aren't known: ${planned.refused}` };
  if (!handles(planned.on, tag)) return { status: "ignored", reason: `no ${tag} handler in ${defaultBranch}'s .agents/ci.ts` };
  const delivery = received.delivery ?? hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  const params: RemoteWorkflowParameters = {
    trigger: "remote", repository: remote, revision: head.hash, event: { type: name, payload: { ...received.fields, delivery } },
  };
  const { refused } = await refusedByBudget(index);
  if (refused) return { status: "ignored", reason: refused };
  const instanceId = hostRunId("event", repo, name, delivery);
  try {
    await workflow.create({ id: instanceId, params });
  } catch (error) {
    try { await workflow.get(instanceId); } catch { throw error; }
  }
  return { status: "started", instanceId, tag, revision: head.hash };
};

/** The run that a red run of the default branch starts, if any. */
export const mainFailedRunId = (repo: string, run: string) => hostRunId("event", repo, "main_failed", run);
/** An agent that made this many red commits in a row needs a person: no count goes further. */
const countedReds = 10;

/** The default branch's own run of a landed commit failed: `MainFailed`, for the `ci.ts` the branch is at. The host's own event, so it
 * is no name the events endpoint takes. Nothing when something landed since: that commit's run says how the branch is now. */
export const tellMainFailed = async (
  environment: ArtifactsEnvironment & { readonly ARTIFACTS: Artifacts },
  workflow: Workflow<WorkflowParameters>,
  index: RunIndex,
  routes: EventRoutes,
  red: { readonly repo: string; readonly branch: string; readonly repository: string; readonly revision: string; readonly run: string; readonly failed: ReadonlyArray<CheckEnd> },
): Promise<Exclude<IngestResult, { readonly status: "rejected" }>> => {
  const { repo, branch, revision, run } = red, [newest, ...before] = await index.landings?.(repo, branch) ?? [];
  if (newest !== revision) return { status: "ignored", reason: `${revision.slice(0, 7)} is not what ${branch} is at` };
  const planned = await routes(repo, revision);
  if ("refused" in planned) return { status: "ignored", reason: `${branch}'s .agents/ci.ts can't be planned without a Container, so its MainFailed handler isn't known: ${planned.refused}` };
  if (!handles(planned.on, "MainFailed")) return { status: "ignored", reason: `no MainFailed handler in ${branch}'s .agents/ci.ts` };
  const { refused } = await refusedByBudget(index);
  if (refused) return { status: "ignored", reason: refused };
  let inARow = 1;
  for (const commit of before.slice(0, countedReds - 1)) {
    // A commit that an earlier pass answered has no run: it was green.
    const own = await index.runFor(repo, landedRunKey(branch, commit)) ?? landedRunId(repo, branch, commit);
    if (await index.answeredBy?.(own) || await runPhase(workflow, own) !== "failed") break;
    inARow++;
  }
  const failed = red.failed.map(({ check, failure }) => ({ check, error: firstError(failure?.lines ?? []) ?? failure?.lines.at(-1) ?? "" }));
  const params: RemoteWorkflowParameters = { trigger: "remote", repository: red.repository, revision, event: { type: "main_failed", payload: { commit: revision, run, failed, inARow } } };
  const instanceId = mainFailedRunId(repo, run);
  try { await workflow.create({ id: instanceId, params }); }
  catch (error) { try { await workflow.get(instanceId); } catch { throw error; } }
  return { status: "started", instanceId, tag: "MainFailed", revision };
};
