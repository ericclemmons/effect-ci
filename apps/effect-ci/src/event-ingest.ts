import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci/github-cloudflare";
import { artifactsCheckoutRepository } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";
import type { ArtifactsEnvironment } from "./artifacts-push.ts";
import { readWorkflowSource } from "./repository-schedule.ts";

// Events that are not pushes: a flag going live, a Workers alert, a Slack reaction, any signed
// webhook. `POST /events/<repo>` with a body `{ "type": "flag_changed", … }`, signed with the
// host's EFFECT_CI_EVENTS_SECRET. The Worker routes it with no Container: it reads the landed
// default-branch head's `.agents/ci.ts` as text (never importing it), and starts a run only when
// its `CI.on({ … })` has a handler for the event's tag. An unhandled event starts nothing.

/** The event names the endpoint accepts, and the `CI.Event` tag each becomes (packages/ci event.ts). */
export const eventTags = {
  flag_changed: "FlagChanged",
  workers_alert: "WorkersAlert",
  slack_reaction: "SlackReaction",
  webhook: "Webhook",
} as const;
export type EventName = keyof typeof eventTags;

const allTags = ["Push", "PullRequest", "MergeQueue", "Dispatch", "Schedule", ...Object.values(eventTags)] as const;

/**
 * The tags `source`'s `CI.on("…", { … })` handles: its handler keys. Prototype: read from the
 * text, as `export const schedule` is. A handler record built elsewhere and imported is missed
 * (the event is then ignored, never run by mistake).
 */
export const eventRoutes = (source: string): ReadonlySet<string> => {
  const start = source.search(/\bCI\.on\s*\(/);
  if (start < 0) return new Set();
  const routes = new Set<string>();
  for (const match of source.slice(start).matchAll(new RegExp(`[{,]\\s*(${allTags.join("|")})\\s*:`, "g"))) routes.add(match[1]!);
  return routes;
};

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

export const isEventsRoute = (path: string) => /^\/events\/[A-Za-z0-9_.-]{1,100}$/.test(path);

/**
 * `POST /events/<repo>`. A signed event becomes a run of the repository's landed default-branch
 * head, with the event and no `ref`: no deploy token, no default-branch receipts or snapshot
 * (deploy-credentials.ts, check-receipts.ts). One delivery is one run: a retry is the same instance.
 */
export const ingestEvent = async (
  request: Request,
  environment: ArtifactsEnvironment & { readonly EFFECT_CI_EVENTS_SECRET?: string },
  workflow: Workflow<WorkflowParameters>,
  landed: (repo: string, branch: string, revision: string) => Promise<boolean>,
): Promise<IngestResult> => {
  const repo = new URL(request.url).pathname.slice("/events/".length);
  const secret = environment.EFFECT_CI_EVENTS_SECRET;
  if (!secret) return { status: "rejected", code: 404, reason: "this host has no EFFECT_CI_EVENTS_SECRET" };
  const body = await request.text();
  if (body.length > 64 * 1024 || !await verifySignature(secret, request.headers.get("x-effect-ci-signature"), body))
    return { status: "rejected", code: 401, reason: "bad or expired x-effect-ci-signature" };
  let payload: Record<string, unknown>;
  try { payload = JSON.parse(body); } catch { return { status: "rejected", code: 400, reason: "body is not JSON" }; }
  const name = typeof payload?.type === "string" ? payload.type : "";
  if (!(name in eventTags)) return { status: "rejected", code: 400, reason: `type must be one of ${Object.keys(eventTags).join(", ")}` };
  const tag = eventTags[name as EventName];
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
  const source = await readWorkflowSource(artifacts, head.hash, environment.EFFECT_CI_PROJECT_ROOT ?? ".");
  if (!source || !eventRoutes(source).has(tag)) return { status: "ignored", reason: `no ${tag} handler in ${defaultBranch}'s .agents/ci.ts` };
  const delivery = request.headers.get("x-effect-ci-delivery") ?? (typeof payload.delivery === "string" ? payload.delivery : undefined)
    ?? hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  const { type: _type, ...fields } = payload;
  const params: RemoteWorkflowParameters = {
    trigger: "remote", repository: remote, revision: head.hash, event: { type: name, payload: { ...fields, delivery } },
  };
  const key = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${repo}\n${name}\n${delivery}`))).slice(0, 24);
  const instanceId = `event-${repo.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32)}-${key}`;
  try {
    await workflow.create({ id: instanceId, params });
  } catch (error) {
    try { await workflow.get(instanceId); } catch { throw error; }
  }
  return { status: "started", instanceId, tag, revision: head.hash };
};
