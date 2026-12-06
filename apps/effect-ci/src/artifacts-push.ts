import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci-testbed/github-cloudflare";
import { artifactsCheckoutRepository } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";

export interface ArtifactsEnvironment {
  readonly ARTIFACTS?: Artifacts;
  readonly EFFECT_CI_ARTIFACTS_NAMESPACE?: string;
}

/** Where `effect-ci push` creates repositories. The host's own Workflow event
 * subscription covers every repository in the namespace: no per-repo setup. */
export const artifactsCapability = (environment: ArtifactsEnvironment) =>
  environment.ARTIFACTS && environment.EFFECT_CI_ARTIFACTS_NAMESPACE
    ? { namespace: environment.EFFECT_CI_ARTIFACTS_NAMESPACE, events: "workflow" as const } : undefined;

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
 * reuse one Workflow instance. `effect-ci push` derives the same ID, so a CLI
 * start and the push event's dispatch never run the same commit twice. */
export const artifactsRunId = (repo: string, revision: string): string =>
  `artifacts-${repo.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48)}-${revision}`;

export const artifactsRemote = (accountId: string, namespace: string, repo: string): string =>
  `https://${accountId}.artifacts.cloudflare.net/git/${namespace}/${repo}.git`;

type RunStart = { readonly started: boolean } | { readonly retry: true };

/** Start the run for one pushed commit unless it already exists. */
const startRun = async (
  workflow: Workflow<WorkflowParameters>, repository: string, repo: string, ref: string, revision: string,
): Promise<RunStart> => {
  const params: RemoteWorkflowParameters = { trigger: "remote", repository, ref, revision };
  const id = artifactsRunId(repo, revision);
  try {
    await workflow.create({ id, params });
    console.info("[artifacts-run]", { id, ref });
    return { started: true };
  } catch (error) {
    // An existing instance means this commit already has a run.
    if (await workflow.get(id).then(() => true, () => false)) return { started: false };
    console.error("[artifacts-run] start failed", { id, error: String(error) });
    return { retry: true };
  }
};

/** Workflow `events` delivery: the dispatcher instance Artifacts starts for each
 * push maps the event to the commit's run. Returns the run ID, or why it was skipped. */
export async function dispatchArtifactsPush(
  body: unknown,
  environment: ArtifactsEnvironment,
  workflow: Workflow<WorkflowParameters>,
): Promise<{ readonly instanceId: string; readonly started: boolean } | { readonly skipped: string }> {
  let event: PushedEvent | undefined;
  try { event = pushedEvent(body); } catch { event = undefined; }
  if (!event) return { skipped: "not a push to a branch commit" };
  if (event.source.namespace !== environment.EFFECT_CI_ARTIFACTS_NAMESPACE) return { skipped: "another namespace" };
  if (event.payload.ref.startsWith("refs/effect-ci/")) return { skipped: "internal ref" };
  const repository = artifactsRemote(event.metadata.accountId, event.source.namespace, event.source.repoName);
  if (!artifactsCheckoutRepository(repository)) return { skipped: "unsupported remote" };
  const result = await startRun(workflow, repository, event.source.repoName, event.payload.ref, event.payload.after);
  if ("retry" in result) throw Error(`Could not start the run for ${event.payload.after}`);
  return { instanceId: artifactsRunId(event.source.repoName, event.payload.after), started: result.started };
}

/** `POST /artifacts/runs` `{ repo, ref, revision }`: `effect-ci push` starts its
 * run without waiting for the `pushed` event, which a new subscription can drop.
 * The ref must already point at the revision in the host's namespace. */
export async function startArtifactsRun(
  request: Request,
  token: string | undefined,
  environment: ArtifactsEnvironment,
  workflow: Workflow<WorkflowParameters>,
): Promise<Response> {
  if (token === undefined || request.headers.get("authorization") !== `Bearer ${token}`)
    return new Response("Unauthorized", { status: 401 });
  if (!environment.ARTIFACTS || !environment.EFFECT_CI_ARTIFACTS_NAMESPACE)
    return new Response("This host does not accept Artifacts pushes", { status: 404 });
  const input = await request.json().catch(() => undefined) as { repo?: unknown; ref?: unknown; revision?: unknown } | undefined;
  const { repo, ref, revision } = input ?? {};
  if (typeof repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repo) ||
      typeof ref !== "string" || !/^refs\/heads\/[^\s]{1,200}$/.test(ref) ||
      typeof revision !== "string" || !sha.test(revision) || revision === zero)
    return new Response("Expected { repo, ref: refs/heads/<branch>, revision: <40-character SHA> }", { status: 400 });
  let repository: string;
  let head: string | undefined;
  try {
    using artifacts = await environment.ARTIFACTS.get(repo);
    repository = (await artifacts.info()).remote;
    [head] = (await artifacts.log({ ref, limit: 1 })).map(commit => commit.hash);
  } catch {
    return new Response(`Artifacts repository ${repo} not found`, { status: 404 });
  }
  if (head !== revision) return new Response(`${ref} is not at ${revision}`, { status: 409 });
  if (!artifactsCheckoutRepository(repository)) return new Response("Unsupported Artifacts remote", { status: 400 });
  const result = await startRun(workflow, repository, repo, ref, revision);
  if ("retry" in result) return new Response("Could not start the run; try again", { status: 503 });
  return Response.json({ instanceId: artifactsRunId(repo, revision) }, { status: result.started ? 201 : 200 });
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
