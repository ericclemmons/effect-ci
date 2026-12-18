// One-tap approval links for hosted runs. When a run waits for approval, the
// host mints signed Approve and Reject links, keeps the pending request in the
// ApprovalStore Durable Object, and sends the links to the host's ntfy topic and
// Google Chat space. `/approvals/{token}` answers each request once.
import { DurableObject } from "cloudflare:workers";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import * as GoogleChat from "@effect-ci/ci/google-chat";
import * as Ntfy from "@effect-ci/ci/ntfy";
import { approvalEventType, type WorkflowParameters } from "@effect-ci/github-cloudflare";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

export interface ApprovalLinksEnvironment {
  /** Signs approval links. Without it (or the public URL), hosted runs send none. */
  readonly EFFECT_CI_APPROVAL_LINK_KEY?: string;
  /** This host's URL, where the links point. */
  readonly EFFECT_CI_PUBLIC_URL?: string;
  readonly NTFY_TOPIC?: string;
  readonly NTFY_SERVER?: string;
  readonly NTFY_TOKEN?: string;
  readonly GOOGLE_CHAT_WEBHOOK_URL?: string;
}

/** A hosted run waits up to 7 days; its links last as long. */
const lifetime = 7 * 24 * 60 * 60 * 1000;

interface Row extends CIInternal.PendingApproval { readonly expires: number; answered: boolean }

/** The approvals hosted runs wait on, one row per run and request. A claim is atomic. */
export class ApprovalStore extends DurableObject {
  async open(run: string, requestId: string, approval: CIInternal.PendingApproval, expires: number): Promise<void> {
    const key = `${run}\n${requestId}`;
    if (!await this.ctx.storage.get(key)) await this.ctx.storage.put(key, { ...approval, expires, answered: false } satisfies Row);
  }

  async pending(run: string, requestId: string): Promise<CIInternal.PendingApproval | undefined> {
    const row = await this.ctx.storage.get<Row>(`${run}\n${requestId}`);
    return row && !row.answered && row.expires > Date.now() ? row : undefined;
  }

  /** True for the first caller only. */
  async claim(run: string, requestId: string): Promise<boolean> {
    const key = `${run}\n${requestId}`;
    const row = await this.ctx.storage.get<Row>(key);
    if (!row || row.answered || row.expires <= Date.now()) return false;
    await this.ctx.storage.put(key, { ...row, answered: true });
    return true;
  }

  /** The decision never reached the run: let another tap try. */
  async release(run: string, requestId: string): Promise<void> {
    const key = `${run}\n${requestId}`;
    const row = await this.ctx.storage.get<Row>(key);
    if (row) await this.ctx.storage.put(key, { ...row, answered: false });
  }
}

const store = (exports: unknown) =>
  (exports as { ApprovalStore: DurableObjectNamespace<ApprovalStore> }).ApprovalStore.getByName("approvals-v1");

/** The notifier layers this host's secrets turn on. */
const notifiers = (environment: ApprovalLinksEnvironment) => [
  ...(environment.NTFY_TOPIC ? [{ id: "ntfy", layer: Ntfy.layer({
    topic: environment.NTFY_TOPIC, ...(environment.NTFY_SERVER ? { server: environment.NTFY_SERVER } : {}) }) }] : []),
  ...(environment.GOOGLE_CHAT_WEBHOOK_URL ? [{ id: "google-chat", layer: GoogleChat.layer }] : []),
];

/** `approvalRequested` for `workflowEntrypoint`: mint, store and send the links. */
export const sendApprovalLinks = async ({ environment, exports, instanceId, step, name, request }: {
  readonly environment: unknown;
  readonly exports: unknown;
  readonly instanceId: string;
  readonly step: { do: <T>(name: string, ...rest: Array<any>) => Promise<T> };
  readonly name: string;
  readonly request: CI.ApprovalRuntimeRequest;
}): Promise<void> => {
  const host = environment as ApprovalLinksEnvironment;
  const destinations = notifiers(host);
  if (!host.EFFECT_CI_APPROVAL_LINK_KEY || !host.EFFECT_CI_PUBLIC_URL || destinations.length === 0) return;
  const links = await step.do(`approval:links:${name}`, async () => {
    const expires = Date.now() + lifetime;
    await store(exports).open(instanceId, request.requestId, {
      title: request.title, summary: request.summary, key: request.key, workflowId: request.workflowId, stepId: request.stepId,
      ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
      ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
    }, expires);
    return CIInternal.mintApprovalLinks(host.EFFECT_CI_APPROVAL_LINK_KEY!, host.EFFECT_CI_PUBLIC_URL!, { run: instanceId, requestId: request.requestId, key: request.key, expires });
  }) as CIInternal.ApprovalLinks;
  const secrets = { resolve: (secret: string) => Effect.succeed(Redacted.make((host as Record<string, string | undefined>)[secret] ?? "")) };
  const event = CI.RunEvent.ApprovalRequested({ workflow: request.workflowId, step: request.stepId, title: request.title, summary: request.summary, links });
  for (const destination of destinations) {
    try {
      // Never retried: a lost acknowledgement must not post twice.
      await step.do(`approval:notify:${name}:${destination.id}`, { retries: { limit: 0, delay: "1 second" }, timeout: "20 seconds" }, async () => {
        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const context = yield* Layer.build(destination.layer).pipe(Effect.provideService(CIInternal.NotifierSecrets, secrets));
          yield* Context.get(context, CI.Notifier).notify(event);
        })));
        return { sent: true };
      });
    } catch {
      console.warn(`[approval-links] ${destination.id}: could not send the approval links; the run still waits`);
    }
  }
};

/** `GET` and `POST /approvals/{token}`. The signed token is the authority, so Access skips this path. */
export const answerApprovalLink = (request: Request, environment: ApprovalLinksEnvironment, exports: unknown,
  workflow: Workflow<WorkflowParameters>): Promise<Response> => {
  if (!environment.EFFECT_CI_APPROVAL_LINK_KEY) return Promise.resolve(new Response("Not found", { status: 404 }));
  const approvals = store(exports);
  return CIInternal.handleApprovalLink(request, {
    secret: environment.EFFECT_CI_APPROVAL_LINK_KEY,
    pending: {
      get: (run, requestId) => approvals.pending(run, requestId),
      settle: async (run, requestId, result) => {
        if (!await approvals.claim(run, requestId)) return false;
        try {
          await (await workflow.get(run)).sendEvent({ type: approvalEventType(requestId), payload: result });
        } catch (error) {
          await approvals.release(run, requestId);
          throw error;
        }
        return true;
      },
    },
    // Unverified: the notifier adds `?via=ntfy` so the run says where the answer came from.
    actor: request => new URL(request.url).searchParams.get("via")?.slice(0, 64) || undefined,
  });
};
