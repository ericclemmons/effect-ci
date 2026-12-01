import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci-testbed/github-cloudflare";
import { artifactsCheckoutRepository } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";

export interface ArtifactsEnvironment {
  readonly ARTIFACTS?: Artifacts;
  readonly EFFECT_CI_ARTIFACTS_NAMESPACE?: string;
  readonly EFFECT_CI_ARTIFACTS_QUEUE?: string;
}

/** Where `effect-ci push` creates repositories and subscribes their pushes. */
export const artifactsCapability = (environment: ArtifactsEnvironment) =>
  environment.ARTIFACTS && environment.EFFECT_CI_ARTIFACTS_NAMESPACE && environment.EFFECT_CI_ARTIFACTS_QUEUE
    ? { namespace: environment.EFFECT_CI_ARTIFACTS_NAMESPACE, queue: environment.EFFECT_CI_ARTIFACTS_QUEUE } : undefined;

interface PushedEvent {
  readonly type: "cf.artifacts.repo.pushed";
  readonly source: { readonly namespace: string; readonly repoName: string };
  readonly metadata: { readonly accountId: string };
  readonly payload: { readonly ref: string; readonly after: string };
}

const sha = /^[a-f0-9]{40}$/;
const zero = "0".repeat(40);

const pushedEvent = (body: unknown): PushedEvent | undefined => {
  const event = (typeof body === "string" ? JSON.parse(body) : body) as Partial<PushedEvent> | undefined;
  if (event?.type !== "cf.artifacts.repo.pushed") return undefined;
  const { source, metadata, payload } = event;
  if (typeof source?.namespace !== "string" || typeof source.repoName !== "string" ||
      typeof metadata?.accountId !== "string" || typeof payload?.ref !== "string" ||
      typeof payload.after !== "string" || !sha.test(payload.after) || payload.after === zero) return undefined;
  return event as PushedEvent;
};

/** Same commit, same run: redelivered events and pushes to several branches
 * reuse one Workflow instance. `effect-ci push` derives the same ID. */
export const artifactsRunId = (repo: string, revision: string): string =>
  `artifacts-${repo.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48)}-${revision}`;

export const artifactsRemote = (accountId: string, namespace: string, repo: string): string =>
  `https://${accountId}.artifacts.cloudflare.net/git/${namespace}/${repo}.git`;

/** Queue consumer for Artifacts `pushed` event subscriptions. Only the bound
 * namespace is accepted: events from other namespaces are acknowledged and dropped. */
export async function startArtifactsRuns(
  batch: MessageBatch,
  environment: ArtifactsEnvironment,
  workflow: Workflow<WorkflowParameters>,
): Promise<void> {
  for (const message of batch.messages) {
    let event: PushedEvent | undefined;
    try { event = pushedEvent(message.body); } catch { event = undefined; }
    if (!event || event.source.namespace !== environment.EFFECT_CI_ARTIFACTS_NAMESPACE) {
      message.ack();
      continue;
    }
    const repository = artifactsRemote(event.metadata.accountId, event.source.namespace, event.source.repoName);
    if (!artifactsCheckoutRepository(repository)) {
      message.ack();
      continue;
    }
    const params: RemoteWorkflowParameters = {
      trigger: "remote", repository, ref: event.payload.ref, revision: event.payload.after,
    };
    const id = artifactsRunId(event.source.repoName, event.payload.after);
    try {
      await workflow.create({ id, params });
      console.info("[artifacts-run]", { id, ref: event.payload.ref });
    } catch (error) {
      // An existing instance means this commit already has a run.
      if (await workflow.get(id).then(() => true, () => false)) { message.ack(); continue; }
      console.error("[artifacts-run] start failed", { id, error: String(error) });
      message.retry();
      continue;
    }
    message.ack();
  }
}

/** Mint a short-lived read token for this run's repository, revoke it after checkout.
 * The token reaches only the host Git proxy, never the workspace. */
export const artifactsCheckout = (environment: ArtifactsEnvironment, parameters: WorkflowParameters) => {
  const remote = artifactsCheckoutRepository(parameters.repository);
  const binding = environment.ARTIFACTS;
  if (!remote || !binding) return undefined;
  const [, namespace, name] = remote.path.match(/^git\/([^/]+)\/(.+)\.git$/) ?? [];
  if (!name || namespace !== environment.EFFECT_CI_ARTIFACTS_NAMESPACE) return undefined;
  return async (checkout: (token: string | undefined) => Promise<void>) => {
    using repo = await binding.get(name);
    const token = await repo.createToken("read", 600);
    try { await checkout(token.plaintext); }
    finally { await repo.revokeToken(token.plaintext).catch(() => false); }
  };
};
