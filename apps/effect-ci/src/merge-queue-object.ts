// The merge queue's home in the host: one Durable Object per repository and
// branch, so every push to a protected branch, from any Worker, joins one line.
import { DurableObject } from "cloudflare:workers";
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import type { ArtifactsEnvironment, RunIndex } from "./artifacts-push.ts";
import { BranchQueue, type MergeQueue, type QueueState } from "./merge-queue.ts";

export class MergeQueueObject extends DurableObject<ArtifactsEnvironment & { readonly ARTIFACTS: Artifacts }> {
  #queue: BranchQueue | undefined;

  #open(repo: string, branch: string) {
    const exports = this.ctx.exports as unknown as { EffectCIWorkflow: Workflow<WorkflowParameters>; CheckReceipts: DurableObjectNamespace };
    return this.#queue ??= new BranchQueue({
      environment: this.env, workflow: exports.EffectCIWorkflow, repo, branch,
      index: exports.CheckReceipts.getByName("receipts-v1") as unknown as RunIndex,
    }, {
      load: () => this.ctx.storage.get<QueueState>("state"),
      save: state => this.ctx.storage.put("state", state),
    });
  }

  /** While anything waits, the queue moves on its own, even with no pusher polling. */
  async #keepMoving() {
    if (await this.#queue?.pending() && !await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + 3000);
  }

  async enqueue(repo: string, branch: string, push: { before: string; after: string }) {
    await this.ctx.storage.put("where", { repo, branch });
    const queued = await this.#open(repo, branch).enqueue(push);
    await this.#keepMoving();
    return queued;
  }

  async poll(repo: string, branch: string, id: string, seen: number) {
    const status = await this.#open(repo, branch).poll(id, seen);
    await this.#keepMoving();
    return status;
  }

  override async alarm() {
    const where = await this.ctx.storage.get<{ repo: string; branch: string }>("where");
    if (!where) return;
    await this.#open(where.repo, where.branch).tick(true);
    await this.#keepMoving();
  }
}

/** The queue for `repo`'s `branch`. */
export const mergeQueue = (namespace: DurableObjectNamespace<MergeQueueObject>, repo: string, branch: string): MergeQueue => {
  const stub = namespace.getByName(`${repo}\n${branch}`);
  return {
    enqueue: push => stub.enqueue(repo, branch, { ...push }),
    poll: (id, seen) => stub.poll(repo, branch, id, seen) as Promise<Awaited<ReturnType<MergeQueue["poll"]>>>,
  };
};
