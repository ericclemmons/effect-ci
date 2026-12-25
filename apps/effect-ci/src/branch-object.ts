// A branch's home in the host: one Durable Object class, `Branch`, per repository and branch.
// It is the branch's supersede state (BranchCoordinator, whose keys it keeps as they are), its
// merge queue (`queue:` keys), and, on the default branch's Object, the repository's schedule
// (`schedule:` keys). Queue and schedule share the Object's one alarm (`alarm:` keys hold each
// one's due time; the alarm is set to the earliest).
import { BranchCoordinator, queueCoordinator, SpanLog } from "@effect-ci/cloudflare";
import * as Cron from "effect/Cron";
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import type { Answered, ArtifactsEnvironment, RunIndex } from "./artifacts-push.ts";
import type { Host } from "./host-object.ts";
import { BranchQueue, type MergeQueue, type QueueState, type QueueWait, type QueueDependencies } from "./merge-queue.ts";
import { callLines, timedCalls, type Calls } from "./timed-calls.ts";
import { nextTick, startScheduledRun, type ScheduleAlarm, type ScheduleState } from "./repository-schedule.ts";

type Where = { repo: string; branch: string; origin?: string };
type Due = "queue" | "schedule";
const dues: ReadonlyArray<Due> = ["queue", "schedule"];

export class Branch extends BranchCoordinator implements ScheduleAlarm {
  /** standalone-worker.ts `answered`, which sets it. */
  static answered: ((environment: never, exports: unknown, calls: Calls, later: (work: Promise<unknown>) => void) => Answered) | undefined;
  /** standalone-worker.ts `queueFor`, which sets it. */
  static settings: ((environment: never, exports: unknown, repo: string, branch: string) => NonNullable<QueueDependencies["settings"]>) | undefined;
  /** The queue's calls since the last time they were written down. */
  readonly #calls = new SpanLog();
  #queue: BranchQueue | undefined;
  #origin: string | undefined;

  get #exports() {
    return this.ctx.exports as unknown as { readonly EffectCIWorkflow: Workflow<WorkflowParameters>; readonly Host: DurableObjectNamespace<Host> };
  }

  protected override async notifyRun(run: string, type: string): Promise<void> {
    await (await this.#exports.EffectCIWorkflow.get(run.replace(/:.*$/, ""))).sendEvent({ type, payload: {} });
  }

  // The one alarm: each user's due time, the alarm at the earliest.
  async #due(kind: Due): Promise<number | undefined> { return this.ctx.storage.get<number>(`alarm:${kind}`); }
  async #arm(kind: Due, at: number | undefined): Promise<void> {
    if (at === undefined) await this.ctx.storage.delete(`alarm:${kind}`);
    else await this.ctx.storage.put(`alarm:${kind}`, at);
    const times = (await Promise.all(dues.map(due => this.#due(due)))).filter((time): time is number => time !== undefined);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
    else await this.ctx.storage.deleteAlarm();
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const kind of dues) {
      const due = await this.#due(kind);
      if (due === undefined || due > now) continue;
      await this.#arm(kind, undefined);
      if (kind === "queue") await this.#queueAlarm(); else await this.#scheduleAlarm();
    }
  }

  // The merge queue (merge-queue.ts): every push to a protected branch, from any Worker, joins one line.
  #open(repo: string, branch: string, origin?: string) {
    this.#origin = origin ?? this.#origin;
    const environment = this.env as ArtifactsEnvironment & { readonly ARTIFACTS: Artifacts };
    return this.#queue ??= new BranchQueue({
      environment: { ...environment, ARTIFACTS: timedCalls(this.#calls, "artifacts", environment.ARTIFACTS, { get: "artifacts" }) },
      workflow: timedCalls(this.#calls, "workflow", this.#exports.EffectCIWorkflow, { get: "workflow" }), repo, branch,
      index: timedCalls(this.#calls, "host", this.#exports.Host.getByName("host")) as unknown as RunIndex,
      ...(Branch.answered ? { answered: Branch.answered(this.env as never, this.ctx.exports, this.#calls, work => this.ctx.waitUntil(work)) } : {}),
      ...(Branch.settings ? { settings: Branch.settings(this.env as never, this.ctx.exports, repo, branch) } : {}),
      unused: async () => !!(await (this.#exports.Host.getByName("host") as unknown as Host).queues(repo, branch)).read?.unused,
      runUrl: id => this.#origin ? `${this.#origin}/runs/${id}` : id,
      later: work => this.ctx.waitUntil(work), calls: this.#calls,
      // A pusher's poll reads lines; the alarm and run-end nudges move the queue.
      pollTickMs: 15_000,
    }, {
      load: () => this.ctx.storage.get<QueueState>("queue:state"),
      save: state => this.ctx.storage.put("queue:state", state),
    });
  }

  /** While anything waits, the queue moves on its own, even with no pusher polling. A run's end
   * nudges it (EffectCIWorkflow), so the alarm is only a safety net: it backs off while nothing
   * changes, from 3 s to a minute, and starts over at each push or nudge. */
  async #keepMoving(soon?: number) {
    if (!await this.#queue?.pending()) return;
    const quiet = await this.ctx.storage.get<number>("queue:quiet") ?? 0;
    const at = Date.now() + (soon ?? Math.min(60_000, 3000 * 2 ** quiet));
    const armed = await this.#due("queue");
    if (!armed || armed > at) await this.#arm("queue", at);
  }

  #say(from: string, received: number) {
    const calls = callLines(this.#calls.take(), received);
    if (calls.length) console.info("[phase] queue calls", { from, ms: Date.now() - received, calls });
  }

  async enqueue(repo: string, branch: string, push: { before: string; after: string }, origin?: string) {
    const received = Date.now();
    await this.ctx.storage.put("queue:where", { repo, branch, ...(origin ? { origin } : {}) } satisfies Where);
    // A commit no check has to run for lands in this very call: should this Object restart meanwhile, the alarm moves the queue.
    await this.#arm("queue", received + 3000);
    const queued = await this.#open(repo, branch, origin).enqueue(push);
    await this.ctx.storage.put("queue:quiet", 0);
    await this.#keepMoving();
    this.#say("enqueue", received);
    return queued;
  }

  /** A push to it is still being stored: start this Object and its queue meanwhile. */
  async wake(repo: string, branch: string, origin?: string) { await this.#open(repo, branch, origin).wake(); }

  async poll(repo: string, branch: string, id: string, seen: number, origin?: string, wait?: QueueWait) {
    const status = await this.#open(repo, branch, origin).poll(id, seen, wait);
    await this.#keepMoving();
    return status;
  }

  async rerun(repo: string, branch: string, run: string, as?: string) {
    const waits = await this.#open(repo, branch).rerun(run, as);
    if (waits) await this.#keepMoving();
    return waits;
  }

  /** A run of this queue ended: move on now if it says it passed, else in a moment (its instance
   * reads errored once it returns). */
  async nudge(passed?: string) {
    const where = await this.ctx.storage.get<Where>("queue:where");
    if (!where) return;
    await this.ctx.storage.put("queue:quiet", 0);
    const queue = this.#open(where.repo, where.branch, where.origin);
    if (passed) queue.passed(passed);
    // The alarm stays: should this Object restart first, it moves the queue.
    await this.#keepMoving(1000);
    if (passed) this.ctx.waitUntil(this.#queueAlarm("nudge").catch(error => console.warn("[merge-queue] its alarm goes on", String(error))));
  }

  async #queueAlarm(from = "alarm") {
    const where = await this.ctx.storage.get<Where>("queue:where");
    if (!where) return;
    const received = Date.now(), before = JSON.stringify(await this.ctx.storage.get("queue:state"));
    await this.#open(where.repo, where.branch, where.origin).tick(true);
    const changed = JSON.stringify(await this.ctx.storage.get("queue:state")) !== before;
    await this.ctx.storage.put("queue:quiet", changed ? 0 : (await this.ctx.storage.get<number>("queue:quiet") ?? 0) + 1);
    await this.#keepMoving();
    this.#say(from, received);
  }

  // The repository's schedule (repository-schedule.ts), on its default branch's Object.
  /** Arms the next tick of `cron`, or disarms when the push removed the export. */
  async set(repo: string, cron: string | undefined): Promise<number | undefined> {
    if (!cron) {
      await this.ctx.storage.delete("schedule:state");
      await this.#arm("schedule", undefined);
      return undefined;
    }
    const before = await this.ctx.storage.get<ScheduleState>("schedule:state");
    await this.ctx.storage.put("schedule:state", { repo, cron } satisfies ScheduleState);
    const armed = await this.#due("schedule");
    if (before?.cron === cron && armed) return armed;
    const next = nextTick(cron, Date.now());
    await this.#arm("schedule", next);
    return next;
  }

  async #scheduleAlarm(): Promise<void> {
    const state = await this.ctx.storage.get<ScheduleState>("schedule:state");
    if (!state) return;
    // The tick this alarm stands for: the latest one not after now.
    const scheduledTime = Cron.prev(Cron.parseUnsafe(state.cron, "UTC"), new Date(Date.now() + 1000)).getTime();
    const index = this.#exports.Host.getByName("host");
    const result = await startScheduledRun(this.env as ArtifactsEnvironment, this.#exports.EffectCIWorkflow, state, scheduledTime,
      (repo, branch, revision) => index.landed(repo, branch, revision), index);
    console.info("[schedule]", { repo: state.repo, cron: state.cron, scheduledTime, ...result });
    await this.#arm("schedule", nextTick(state.cron, Date.now()));
  }
}

const branchObject = (namespace: DurableObjectNamespace<Branch>, repo: string, branch: string) => namespace.getByName(`${repo}\n${branch}`);

/** Tell `repo`'s `branch` queue that one of its runs ended; `passed`, the run that did. */
export const nudgeQueue = (namespace: DurableObjectNamespace<Branch>, repo: string, branch: string, passed?: string) =>
  branchObject(namespace, repo, branch).nudge(passed);

/** The queue for `repo`'s `branch`, on the host at `origin`. */
export const mergeQueue = (namespace: DurableObjectNamespace<Branch>, repo: string, branch: string, origin?: string): MergeQueue => {
  // A stub each: one whose Object restarted (a deploy) answers no more.
  const stub = () => branchObject(namespace, repo, branch);
  return {
    enqueue: push => stub().enqueue(repo, branch, { ...push }, origin),
    poll: (id, seen, wait) => stub().poll(repo, branch, id, seen, origin, wait) as Promise<Awaited<ReturnType<MergeQueue["poll"]>>>,
    rerun: async (run, as) => await stub().rerun(repo, branch, run, as),
  };
};

/** Starts what a push to `repo`'s `branch` needs once `commit` is stored: the branch's queue, and the commit's own records,
 * an Object that never existed before. Reads only: a push that is refused leaves nothing. */
export const wakeQueue = (namespace: DurableObjectNamespace<Branch>, push: { readonly repo: string; readonly repository: string; readonly branch: string; readonly commit: string; readonly origin?: string }) =>
  Promise.all([branchObject(namespace, push.repo, push.branch).wake(push.repo, push.branch, push.origin),
    queueCoordinator(namespace as unknown as DurableObjectNamespace, push.repository, push.branch, push.commit).head()]);

/** `repo`'s schedule alarm: on its default branch's Object. */
export const scheduleAlarm = (namespace: DurableObjectNamespace<Branch>) => (repo: string, defaultBranch: string): ScheduleAlarm =>
  branchObject(namespace, repo, defaultBranch) as unknown as ScheduleAlarm;
