// A run whose question was asked before the host was updated: other code can't safely go on with it, and a yes counts only for the
// question that the person saw. So it ends, and "Run again" on its page starts the same commit anew, which asks again.
import * as CIInternal from "@effect-ci/ci/internal";
import { approvalEventType, eventsSoFar, type RemoteWorkflowParameters, type WorkflowParameters } from "@effect-ci/github-cloudflare/worker";
import { sharedDigest } from "@effect-ci/cloudflare/shared-key";
import { landedRunKey, queueRunKey, runEnded, runState, type RunIndex } from "./artifacts-push.ts";
import type { MergeQueue } from "./merge-queue.ts";
import { artifactsRunId, landedRunId, queueRunId } from "./run-ids.ts";

const { hostUpdated, updatedActor } = CIInternal;

/** Ends a run that wakes under another release than it asked its open question under, before it does any work. One that waits for nobody goes on. */
export const endsAfterUpdate = async (step: { readonly do: (name: string, callback: () => Promise<{ readonly release: string | null }>) => Promise<{ readonly release: string | null }> }, release: string | undefined, instance: () => Promise<WorkflowInstance>): Promise<void> => {
  const began = await step.do("host release", async () => ({ release: release ?? null }));
  if (!release || began.release === release) return;
  // Not known: the question itself finds out, when the run gets back to it (github-cloudflare's approval handler).
  const events = await instance().then(instance => eventsSoFar(instance)).catch(() => []);
  if (CIInternal.closedQuestions(CIInternal.runQuestions(events), release).length) throw new Error(hostUpdated);
};

/** The id of the run that `run` is run again as: the same whoever presses, however often. */
export const againRunId = (run: string): string =>
  `${run.replace(/^(.*-[0-9a-f]{40})-[0-9a-z]+$/, "$1").replace(/-r[0-9a-f]{7}$/, "")}-r${sharedDigest("run again", run).slice(0, 7)}`;

export interface RunAgain {
  readonly workflow: Workflow<WorkflowParameters>;
  readonly index: RunIndex;
  readonly release: string | undefined;
  /** The run's repository on this host, and its default branch. */
  readonly repository: (parameters: WorkflowParameters) => Promise<{ readonly repo: string; readonly main: string } | undefined>;
  /** The commit that landed on the default branch after this run's. */
  readonly landedLater: (parameters: WorkflowParameters) => Promise<string | undefined>;
  readonly refused: () => Promise<string | undefined>;
  readonly queue: (repo: string, branch: string) => Pick<MergeQueue, "rerun">;
  readonly pollMs?: number;
}

const no = (status: number, why: string) => new Response(`${why}\n`, { status });

/** `POST /runs/<id>/again`: the same commit, on the same branch, for the same event, with nothing answered. */
export const runAgain = async (id: string, host: RunAgain): Promise<Response> => {
  const { index, release } = host, workflow = host.workflow as Parameters<typeof runEnded>[0];
  const instance = await workflow.get(id).catch((error: unknown) => { if (/not.?found/i.test(String(error))) return undefined; throw error; });
  if (!instance) return no(404, "No such run");
  const again = againRunId(id), started = () => Response.json({ run: again });
  if (await runState(workflow, again)) return started();
  const { status, error } = await instance.status(), ended = ["complete", "errored", "terminated"].includes(status);
  const events = await eventsSoFar(instance), closed = CIInternal.closedQuestions(CIInternal.runQuestions(events), release);
  if (ended ? status !== "errored" || ![hostUpdated, updatedActor].some(why => error?.message?.includes(why)) : !closed.length)
    return no(409, "Only a run whose question was closed by an update of the host runs again here");
  const { mustRun: _, ...parameters } = (events.find(({ type }) => type === "workflow_started") as { readonly params?: unknown } | undefined)?.params as RemoteWorkflowParameters & { readonly ssh?: unknown } ?? {};
  const at = parameters.trigger === "remote" && !parameters.ssh ? await host.repository(parameters) : undefined;
  if (!at) return no(409, "The host can't run this one again: push the commit again");
  const { repo, main } = at, { revision, ref, queue } = parameters, own = (first: string) => id === first || id.startsWith(`${first}-`);
  const older = async () => {
    const later = await host.landedLater(parameters);
    return later && no(409, `${later.slice(0, 7)} landed on ${main} since, so this older commit doesn't run again`);
  };
  const moved = await older();
  if (moved) return moved;
  const inQueue = queue && await host.queue(repo, queue.base).rerun(id);
  if (queue && !inQueue && (await index.pendingMerge?.(repo, revision))?.branch !== queue.base) return no(409, `This commit isn't in ${queue.base}'s queue any more: push it again`);
  const refused = await host.refused();
  if (refused) return no(402, refused);

  /** Never two runs that may act: the old one takes no yes any more once it ended. */
  const end = async () => {
    if (ended) return true;
    // A no: if it still runs under the old release, that ends it too.
    for (const { requestId } of closed) await instance.sendEvent({ type: await approvalEventType(requestId), payload: { decision: "rejected", actor: updatedActor } }).catch(() => undefined);
    for (const until = Date.now() + 30_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, host.pollMs ?? 500)))
      if (await runEnded(workflow, id).catch(() => false)) return true;
    return false;
  };
  const start = async () => {
    // Where the commit's run is looked up.
    const branch = ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : main;
    const key = queue ? own(queueRunId(repo, queue.base, revision)) && queueRunKey(queue.base, revision) : own(landedRunId(repo, branch, revision)) ? landedRunKey(branch, revision) : own(artifactsRunId(repo, revision)) && revision;
    if (key) await index.setRunFor(repo, key, again);
    await workflow.create({ id: again, params: parameters }).catch(async (error: unknown) => { if (!await runState(workflow, again)) throw error; });
    console.info("[run again]", { id, again, ref });
  };
  const still = "The old run hasn't ended yet: try again in a moment";
  // Its queue follows the new run before the old one ends, or that would refuse the push. It deploys nothing.
  if (inQueue) { await start(); await host.queue(repo, queue.base).rerun(id, again); return await end() ? started() : no(503, still); }
  if (!await end()) return no(503, still);
  const since = await older();
  if (since) return since;
  await start();
  return started();
};
