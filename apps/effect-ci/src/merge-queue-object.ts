// The merge queue's home in the host: one Durable Object per repository and
// branch, so every push to a protected branch, from any Worker, joins one line.
import { DurableObject } from "cloudflare:workers";
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import type { ArtifactsEnvironment, RunIndex } from "./artifacts-push.ts";
import { BranchQueue, type MergeQueue, type QueueState } from "./merge-queue.ts";

export class MergeQueueObject extends DurableObject<ArtifactsEnvironment & { readonly ARTIFACTS: Artifacts }> {
  #queue: BranchQueue | undefined;
  #origin: string | undefined;

  #open(repo: string, branch: string, origin?: string) {
    this.#origin = origin ?? this.#origin;
    const exports = this.ctx.exports as unknown as { EffectCIWorkflow: Workflow<WorkflowParameters>; CheckReceipts: DurableObjectNamespace };
    return this.#queue ??= new BranchQueue({
      environment: this.env, workflow: exports.EffectCIWorkflow, repo, branch,
      index: exports.CheckReceipts.getByName("receipts-v1") as unknown as RunIndex,
      runUrl: id => this.#origin ? `${this.#origin}/runs/${id}` : id,
      // A pusher's poll reads lines; the alarm and run-end nudges move the queue.
      pollTickMs: 15_000,
    }, {
      load: () => this.ctx.storage.get<QueueState>("state"),
      save: state => this.ctx.storage.put("state", state),
    });
  }

  /** While anything waits, the queue moves on its own, even with no pusher polling. A run's end
   * nudges it (EffectCIWorkflow), so the alarm is only a safety net: it backs off while nothing
   * changes, from 3 s to a minute, and starts over at each push or nudge. */
  async #keepMoving(soon?: number) {
    if (!await this.#queue?.pending()) return;
    const quiet = await this.ctx.storage.get<number>("quiet") ?? 0;
    const at = Date.now() + (soon ?? Math.min(60_000, 3000 * 2 ** quiet));
    const armed = await this.ctx.storage.getAlarm();
    if (!armed || armed > at) await this.ctx.storage.setAlarm(at);
  }

  async enqueue(repo: string, branch: string, push: { before: string; after: string }, origin?: string) {
    await this.ctx.storage.put("where", { repo, branch, ...(origin ? { origin } : {}) });
    const queued = await this.#open(repo, branch, origin).enqueue(push);
    await this.ctx.storage.put("quiet", 0);
    await this.#keepMoving();
    return queued;
  }

  async poll(repo: string, branch: string, id: string, seen: number, origin?: string) {
    const status = await this.#open(repo, branch, origin).poll(id, seen);
    await this.#keepMoving();
    return status;
  }

  /** A run of this queue ended: move on in a moment (its instance reads complete once it returns). */
  async nudge() {
    if (!await this.ctx.storage.get("where")) return;
    await this.ctx.storage.put("quiet", 0);
    const where = await this.ctx.storage.get<{ repo: string; branch: string; origin?: string }>("where");
    this.#open(where!.repo, where!.branch, where!.origin);
    await this.#keepMoving(1000);
  }

  override async alarm() {
    const where = await this.ctx.storage.get<{ repo: string; branch: string; origin?: string }>("where");
    if (!where) return;
    const before = JSON.stringify(await this.ctx.storage.get("state"));
    await this.#open(where.repo, where.branch, where.origin).tick(true);
    const changed = JSON.stringify(await this.ctx.storage.get("state")) !== before;
    await this.ctx.storage.put("quiet", changed ? 0 : (await this.ctx.storage.get<number>("quiet") ?? 0) + 1);
    await this.#keepMoving();
  }
}

/** The queue for `repo`'s `branch`, on the host at `origin`. */
/** Tell `repo`'s `branch` queue that one of its runs ended. */
export const nudgeQueue = (namespace: DurableObjectNamespace<MergeQueueObject>, repo: string, branch: string) =>
  namespace.getByName(`${repo}\n${branch}`).nudge();

export const mergeQueue = (namespace: DurableObjectNamespace<MergeQueueObject>, repo: string, branch: string, origin?: string): MergeQueue => {
  const stub = namespace.getByName(`${repo}\n${branch}`);
  return {
    enqueue: push => stub.enqueue(repo, branch, { ...push }, origin),
    poll: (id, seen) => stub.poll(repo, branch, id, seen, origin) as Promise<Awaited<ReturnType<MergeQueue["poll"]>>>,
  };
};
