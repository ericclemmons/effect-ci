import { DurableObject } from "cloudflare:workers";
import * as Cron from "effect/Cron";
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import type { ArtifactsEnvironment } from "./artifacts-push.ts";
import type { CheckReceipts } from "./check-receipts-store.ts";
import { nextTick, startScheduledRun, type ScheduleAlarm, type ScheduleState } from "./repository-schedule.ts";

/** One per repository: holds its schedule and the alarm for the next tick. */
export class RepositorySchedule extends DurableObject<ArtifactsEnvironment> implements ScheduleAlarm {
  /** Arms the next tick of `cron`, or disarms when the push removed the export. */
  async set(repo: string, cron: string | undefined): Promise<number | undefined> {
    if (!cron) {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return undefined;
    }
    const before = await this.ctx.storage.get<ScheduleState>("schedule");
    await this.ctx.storage.put("schedule", { repo, cron } satisfies ScheduleState);
    const alarm = await this.ctx.storage.getAlarm();
    if (before?.cron === cron && alarm) return alarm;
    const next = nextTick(cron, Date.now());
    await this.ctx.storage.setAlarm(next);
    return next;
  }

  override async alarm(): Promise<void> {
    const state = await this.ctx.storage.get<ScheduleState>("schedule");
    if (!state) return;
    // The tick this alarm stands for: the latest one not after now.
    const scheduledTime = Cron.prev(Cron.parseUnsafe(state.cron, "UTC"), new Date(Date.now() + 1000)).getTime();
    const exports = this.ctx.exports as unknown as { readonly EffectCIWorkflow: Workflow<WorkflowParameters>;
      readonly CheckReceipts: DurableObjectNamespace<CheckReceipts> };
    const index = exports.CheckReceipts.getByName("receipts-v1");
    const result = await startScheduledRun(this.env, exports.EffectCIWorkflow, state, scheduledTime,
      (repo, branch, revision) => index.landed(repo, branch, revision));
    console.info("[schedule]", { repo: state.repo, cron: state.cron, scheduledTime, ...result });
    await this.ctx.storage.setAlarm(nextTick(state.cron, Date.now()));
  }
}

/** The alarm for `repo`. */
export const scheduleAlarm = (namespace: DurableObjectNamespace<RepositorySchedule>) => (repo: string): ScheduleAlarm => namespace.getByName(repo);
