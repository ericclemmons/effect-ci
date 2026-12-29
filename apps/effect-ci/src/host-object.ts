import type * as CIInternal from "@effect-ci/ci/internal";
import { DurableObject } from "cloudflare:workers";
import { acquireSlot, containerSlotEventType, defaultMaxContainers, emptyBudget, expireSlots, releaseSlot, slotAhead, slotEnds, slotLease,
  type BudgetState, type SlotWaiter } from "./container-budget.ts";
import { addUsage, budgetNotice, budgetStatus, currentSpend, parseBudget, type Spend } from "./spend.ts";
import type { BudgetStatus } from "../budget.ts";
import type { ContainerUsage } from "@effect-ci/cloudflare/container-meter";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import type { KeptPlan } from "./kept-plan.ts";
import type { AnsweredBy } from "./artifacts-push.ts";
import type { DependencyImage } from "./dependency-image.ts";

// Keep the newest receipts per check: a check rarely has more live input sets than branches.
const maximumReceipts = 5;

interface HostEnvironment {
  /** `ci setup --budget` (spend.ts parseBudget). */
  readonly EFFECT_CI_BUDGET?: string;
  /** What a new host was deployed with: its budget until there is another. */
  readonly EFFECT_CI_FIRST_BUDGET?: string;
  readonly EFFECT_CI_HOST_NAME?: string;
  readonly EFFECT_CI_MAX_CONTAINERS?: string;
}

/** A run, and when it started, in ms. */
export interface LatestRun { readonly run: string; readonly at: number }

/** The image the last landing of a slot wanted, and those built or being built that no run started from yet. */
interface DependencyBuilds { readonly last?: string; readonly unusedImages: ReadonlyArray<string> }

/** The host's one Object (`hostObject`, named "host"): check receipts, the run index
 * and built images, and the Container budget (container-budget.ts). Receipts' integrity
 * comes from the host's signature, not from this store. Receipts are `${repo}/` keys; everything
 * else is a `#` key, so none collide. */
/** The queues that `commit`'s `ci.ts` provides (`CI.mergeQueue`), and the branches it protects (`CI.protect`, and those with a queue). */
export interface QueuesRead { readonly commit: string; readonly queues: ReadonlyArray<CIInternal.MergeQueueSettings>; readonly protects: ReadonlyArray<string>; /** It provides none, and handles `MergeQueue`. */ readonly unused?: true }

export class Host extends DurableObject<HostEnvironment> {
  async forRepository(repo: string): Promise<ReadonlyArray<CheckReceipt>> {
    const lists = await this.ctx.storage.list<ReadonlyArray<CheckReceipt>>({ prefix: `${repo}/` });
    return [...lists.values()].flat();
  }
  async add(repo: string, key: string, receipt: CheckReceipt): Promise<void> {
    const existing = (await this.ctx.storage.get<ReadonlyArray<CheckReceipt>>(`${repo}/${key}`)) ?? [];
    await this.ctx.storage.put(`${repo}/${key}`,
      [receipt, ...existing.filter(entry => entry.claim.evidence !== receipt.claim.evidence)].slice(0, maximumReceipts));
  }

  // Run index for Artifacts pushes. `#` keys never collide with `${repo}/` receipts.
  /** The run answering this commit, when it is not the commit's own first run. */
  async runFor(repo: string, revision: string): Promise<string | undefined> {
    return this.ctx.storage.get<string>(`#run-commit/${repo}/${revision}`);
  }
  async setRunFor(repo: string, revision: string, instanceId: string): Promise<void> {
    await this.ctx.storage.put(`#run-commit/${repo}/${revision}`, instanceId);
  }

  /** A repository's newest run: one key each, however many ran. A run says so again when it resumes, maybe after a newer one started. */
  async startedRun(repo: string, run: string, at: number): Promise<void> {
    const latest = await this.ctx.storage.get<LatestRun>(`#latest-run/${repo}`);
    if (!latest || latest.at < at) await this.ctx.storage.put(`#latest-run/${repo}`, { run, at } satisfies LatestRun);
  }
  /** Each repository's newest run, for the repository list; one that had none since the host keeps them is left out. */
  async latestRuns(repos: ReadonlyArray<string>): Promise<Readonly<Record<string, LatestRun>>> {
    const kept = await Promise.all(repos.map(async repo => [repo, await this.ctx.storage.get<LatestRun>(`#latest-run/${repo}`)] as const));
    return Object.fromEntries(kept.filter((entry): entry is readonly [string, LatestRun] => entry[1] !== undefined));
  }

  /** How the last green run of a repository's `ref` was planned and what it asked (kept-plan.ts). */
  async keptPlan(repo: string, ref: string): Promise<KeptPlan | undefined> {
    return this.ctx.storage.get<KeptPlan>(`#kept-plan/${repo}/${ref}`);
  }
  async keepPlan(repo: string, ref: string, plan: KeptPlan): Promise<void> {
    const last = (await this.#planRuns(repo, ref)).last;
    if (last === undefined || last === plan.run) await this.ctx.storage.put(`#kept-plan/${repo}/${ref}`, plan);
  }
  /** The default branch's runs: the last one started, and those still going, which may still ship. */
  async #planRuns(repo: string, ref: string): Promise<{ readonly last?: string; readonly going: ReadonlyArray<string> }> {
    return await this.ctx.storage.get(`#plan-runs/${repo}/${ref}`) ?? { going: [] };
  }
  async startPlan(repo: string, ref: string, run: string): Promise<void> {
    const { going } = await this.#planRuns(repo, ref);
    if (going.includes(run)) return;
    await this.ctx.storage.put(`#plan-runs/${repo}/${ref}`, { last: run, going: [...going, run] });
    await this.ctx.storage.delete(`#kept-plan/${repo}/${ref}`);
  }
  async endPlan(repo: string, ref: string, run: string): Promise<void> {
    const runs = await this.#planRuns(repo, ref);
    if (runs.going.includes(run)) await this.ctx.storage.put(`#plan-runs/${repo}/${ref}`, { ...runs, going: runs.going.filter(other => other !== run) });
  }
  async plansGoing(repo: string, ref: string): Promise<ReadonlyArray<string>> { return (await this.#planRuns(repo, ref)).going; }
  async answeredBy(run: string): Promise<AnsweredBy | undefined> { return this.ctx.storage.get<AnsweredBy>(`#answered/${run}`); }
  async setAnswered(run: string, by: AnsweredBy): Promise<void> { await this.ctx.storage.put(`#answered/${run}`, by); }

  // The runs that minted a token (deploy-credentials.ts `Minting`), until it is revoked.
  async minting(run: string): Promise<void> { await this.ctx.storage.put(`#minted/${run}`, Date.now()); }
  async minted(run: string): Promise<boolean> { return await this.ctx.storage.get(`#minted/${run}`) !== undefined; }
  async revoked(run: string): Promise<void> { await this.ctx.storage.delete(`#minted/${run}`); }

  // Gated branches (artifacts-push.ts). `#` keys never collide with receipts.
  async recordHostMove(repo: string, branch: string, before: string, after: string): Promise<void> {
    await this.ctx.storage.put(`#host-move/${repo}/${branch}/${before}/${after}`, Date.now());
  }
  async forgetHostMove(repo: string, branch: string, before: string, after: string): Promise<void> {
    await this.ctx.storage.delete(`#host-move/${repo}/${branch}/${before}/${after}`);
  }
  async takeHostMove(repo: string, branch: string, before: string, after: string): Promise<boolean> {
    return this.ctx.storage.delete(`#host-move/${repo}/${branch}/${before}/${after}`);
  }
  async setPendingMerge(repo: string, revision: string, merge: { branch: string; base: string }): Promise<void> {
    await this.ctx.storage.put(`#pending-merge/${repo}/${revision}`, merge);
  }
  async pendingMerge(repo: string, revision: string): Promise<{ branch: string; base: string } | undefined> {
    return this.ctx.storage.get<{ branch: string; base: string }>(`#pending-merge/${repo}/${revision}`);
  }
  async takePendingMerge(repo: string, revision: string): Promise<{ branch: string; base: string } | undefined> {
    const merge = await this.ctx.storage.get<{ branch: string; base: string }>(`#pending-merge/${repo}/${revision}`);
    if (merge) await this.ctx.storage.delete(`#pending-merge/${repo}/${revision}`);
    return merge;
  }
  /** Commits the host landed on a gated branch: only their branch runs deploy. */
  async landed(repo: string, branch: string, revision: string): Promise<boolean> {
    return (await this.ctx.storage.get<number>(`#landed/${repo}/${branch}/${revision}`)) !== undefined;
  }
  /** The queues the default branch's `ci.ts` provides, as last read, and the commit that branch is at. */
  async queues(repo: string, defaultBranch: string): Promise<{ readonly landed?: string; readonly read?: QueuesRead }> {
    const [[landed], read] = await Promise.all([this.landings(repo, defaultBranch), this.ctx.storage.get<QueuesRead>(`#queues/${repo}`)]);
    return { ...(landed ? { landed } : {}), ...(read ? { read } : {}) };
  }
  async keepQueues(repo: string, read: QueuesRead): Promise<void> { await this.ctx.storage.put(`#queues/${repo}`, read); }
  /** Whether that was before any check of it ran: the branch had no queue. */
  async landedFirst(repo: string, branch: string, revision: string): Promise<boolean> {
    return (await this.ctx.storage.get(`#landed-first/${repo}/${branch}/${revision}`)) === true;
  }
  async setLanded(repo: string, branch: string, revision: string, first = false): Promise<void> {
    if (first) await this.ctx.storage.put(`#landed-first/${repo}/${branch}/${revision}`, true);
    // Only now may its queue run answer the next commit in the queue (queueRef's key, in artifacts-push.ts).
    const kept = `#kept-plan/${repo}/refs/effect-ci/queue/${branch}/`, plan = await this.ctx.storage.get<KeptPlan>(kept + revision);
    if (plan) { await this.ctx.storage.put(kept + "landed", plan); await this.ctx.storage.delete(kept + revision); }
    const landings = `#landings/${repo}/${branch}`;
    await this.ctx.storage.put({ [`#landed/${repo}/${branch}/${revision}`]: Date.now(),
      [landings]: [revision, ...(await this.landings(repo, branch)).filter(other => other !== revision)].slice(0, 100) });
  }
  /** The last of them, newest first: a queued commit's checks reuse what these passed. */
  async landings(repo: string, branch: string): Promise<ReadonlyArray<string>> {
    return await this.ctx.storage.get<ReadonlyArray<string>>(`#landings/${repo}/${branch}`) ?? [];
  }
  /** When each repository's `branch` last landed a commit, in ms; one that never did is left out. */
  async lastLandings(repos: ReadonlyArray<{ readonly name: string; readonly branch: string }>): Promise<Readonly<Record<string, number>>> {
    const entries = await Promise.all(repos.map(async ({ name, branch }) => {
      const [last] = await this.landings(name, branch);
      return [name, last && await this.ctx.storage.get<number>(`#landed/${name}/${branch}/${last}`)] as const;
    }));
    return Object.fromEntries(entries.filter((entry): entry is readonly [string, number] => typeof entry[1] === "number"));
  }

  // Images runs built (CI.image, host-images.ts). `#image/` keys never collide either.
  /** Remember an image a run built and pushed: its digest-pinned reference. */
  async recordImage(name: string, ref: string, now: number): Promise<void> {
    await this.ctx.storage.put(`#image/${name}`, { ref, usedAt: now });
  }
  /** The reference to start for a built image, marking it used now. */
  async useImage(name: string, now: number): Promise<string | undefined> {
    const image = await this.ctx.storage.get<{ ref: string; usedAt: number }>(`#image/${name}`);
    if (!image) return undefined;
    await this.ctx.storage.put(`#image/${name}`, { ...image, usedAt: now });
    return image.ref;
  }
  /** Every image runs built, most recently used first. */
  async builtImages(): Promise<ReadonlyArray<{ name: string; ref: string; usedAt: number }>> {
    const entries = await this.ctx.storage.list<{ ref: string; usedAt: number }>({ prefix: "#image/" });
    return [...entries].map(([key, value]) => ({ name: key.slice("#image/".length), ...value }))
      .filter(image => typeof image.ref === "string").sort((a, b) => b.usedAt - a.usedAt);
  }
  // Each repository's dependency image (dependency-image.ts): the current one, and replaced ones to delete.
  async dependencyImage(repo: string): Promise<DependencyImage | undefined> {
    return this.ctx.storage.get<DependencyImage>(`#dependencies/${repo}`);
  }
  /** `image` is the repository's now. The one it replaces is deleted by a later build: running checks may still start from it. */
  async setDependencyImage(repo: string, image: NonNullable<DependencyImage["image"]>, now: number): Promise<void> {
    const { image: previous, building } = await this.dependencyImage(repo) ?? {};
    // By name, its registry tag: built again, a name is one tag, now of the new image.
    if (previous && previous.name !== image.name) await this.ctx.storage.put(`#dependencies-unused/${previous.name}`, now);
    await this.ctx.storage.delete(`#dependencies-unused/${image.name}`);
    await this.ctx.storage.put(`#dependencies/${repo}`, { image, ...(building && building.name !== image.name ? { building } : {}) } satisfies DependencyImage);
  }
  /** A build started: until it ends, runs without an image say so. */
  async buildingDependencyImage(repo: string, building: NonNullable<DependencyImage["building"]>): Promise<void> {
    await this.ctx.storage.put(`#dependencies/${repo}`, { ...await this.dependencyImage(repo), building } satisfies DependencyImage);
  }
  /** A failed build is recorded: the image in use stays, and it isn't one no run started from. */
  async failDependencyImage(repo: string, failed: NonNullable<DependencyImage["failed"]>): Promise<void> {
    const { building, ...current } = await this.dependencyImage(repo) ?? {};
    await this.ctx.storage.put(`#dependencies/${repo}`, { ...current, failed, ...(building && building.name !== failed.name ? { building } : {}) } satisfies DependencyImage);
    const builds = await this.ctx.storage.get<DependencyBuilds>(`#dependencies-attempts/${repo}`);
    if (builds) await this.ctx.storage.put(`#dependencies-attempts/${repo}`, { ...builds, unusedImages: builds.unusedImages.filter(name => name !== failed.name) });
  }
  /** Whether a landing that wants the image `name` builds it. After two builds no run started from (each landing changes
   * its dependencies or its CI.image), only one that wants what the landing before it wanted. */
  async buildsDependencyImage(slot: string, name: string): Promise<boolean> {
    const { last, unusedImages } = await this.ctx.storage.get<DependencyBuilds>(`#dependencies-attempts/${slot}`) ?? { unusedImages: [] };
    const builds = unusedImages.length < 2 || last === name;
    await this.ctx.storage.put(`#dependencies-attempts/${slot}`, { last: name, unusedImages: builds && !unusedImages.includes(name) ? [...unusedImages, name] : unusedImages });
    return builds;
  }
  /** A run starts from the slot's image. */
  async usesDependencyImage(slot: string): Promise<void> {
    const builds = await this.ctx.storage.get<DependencyBuilds>(`#dependencies-attempts/${slot}`);
    if (builds?.unusedImages.length) await this.ctx.storage.put(`#dependencies-attempts/${slot}`, { ...builds, unusedImages: [] });
  }
  /** The names of dependency images replaced before `before`. */
  async replacedDependencyImages(before: number): Promise<ReadonlyArray<string>> {
    return [...await this.ctx.storage.list<number>({ prefix: "#dependencies-unused/" })]
      .filter(([, replacedAt]) => replacedAt < before).map(([key]) => key.slice("#dependencies-unused/".length));
  }
  /** False when it is the repository's image again. */
  async forgetDependencyImage(name: string): Promise<boolean> {
    return this.ctx.storage.delete(`#dependencies-unused/${name}`);
  }
  /** False when a run used it after `usedAt`: it stays. */
  async forgetImage(name: string, usedAt: number): Promise<boolean> {
    if ((await this.ctx.storage.get<{ usedAt: number }>(`#image/${name}`))?.usedAt !== usedAt) return false;
    return this.ctx.storage.delete(`#image/${name}`);
  }

  // What Containers cost this month, and the budget (spend.ts): `#spend`.
  async meter(usage: ContainerUsage): Promise<void> {
    const now = Date.now(), spend = currentSpend(await this.ctx.storage.get<Spend>("#spend"), now, this.limit()?.day ?? 1);
    addUsage(spend, usage, now);
    await this.ctx.storage.put("#spend", spend);
  }
  private limit() { return parseBudget(this.env.EFFECT_CI_BUDGET || this.env.EFFECT_CI_FIRST_BUDGET); }
  async budget(): Promise<BudgetStatus> {
    return budgetStatus(await this.ctx.storage.get<Spend>("#spend"), this.limit(), Date.now());
  }
  /** What a push says about the budget, and why it starts nothing once that is used. */
  async budgetNotice(): Promise<ReturnType<typeof budgetNotice>> {
    return budgetNotice(await this.budget(), this.env.EFFECT_CI_HOST_NAME);
  }

  private cap(): number {
    const value = Number(this.env.EFFECT_CI_MAX_CONTAINERS);
    return Number.isInteger(value) && value >= 1 && value <= 1000 ? value : defaultMaxContainers;
  }

  private async state(): Promise<BudgetState> {
    return (await this.ctx.storage.get<BudgetState>("#budget")) ?? emptyBudget();
  }

  // The Container budget (container-budget.ts): `#budget`, and the Object's one alarm.
  /** Saves the budget, arms the reclaim alarm while any slot is held, and tells granted runs. */
  private async save(state: BudgetState, granted: ReadonlyArray<SlotWaiter>): Promise<void> {
    await this.ctx.storage.put("#budget", state);
    const next = Math.min(...Object.values(state.leases).map(lease => slotEnds(lease)));
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next + 1000);
    else await this.ctx.storage.deleteAlarm();
    for (const waiter of granted) await this.notify(waiter);
  }

  /** A granted run is told by event; a run that is gone frees the slot again. */
  private async notify(waiter: SlotWaiter): Promise<void> {
    const stepId = waiter.key.slice(waiter.instance.length + 1);
    try {
      const workflow = (this.ctx.exports as unknown as { EffectCIWorkflow: Workflow }).EffectCIWorkflow;
      await (await workflow.get(waiter.instance)).sendEvent({ type: containerSlotEventType(stepId, waiter.turn), payload: {} });
      console.info("[container-budget] granted", waiter);
    } catch (error) {
      console.warn("[container-budget] run gone, freeing its slot", { ...waiter, error: String(error) });
      await this.release(waiter.instance, stepId);
    }
  }

  /** A slot for this run's check now, or false: the run then waits for `containerSlotEventType(stepId, turn)`. */
  async acquire(instance: string, stepId: string, turn = 1, main = false): Promise<boolean> {
    const state = await this.state();
    const granted = acquireSlot(state, this.cap(), `${instance}:${stepId}`, instance, Date.now(), turn, main);
    await this.save(state, []);
    if (!granted) console.info("[container-budget] waiting", { instance, stepId, main, held: Object.keys(state.leases).length, cap: this.cap() });
    return granted;
  }

  /** A slot for a check the push starts before its run asks (container-budget.ts `slotAhead`). */
  async acquireAhead(instance: string, stepId: string, keepMs: number): Promise<boolean> {
    const state = await this.state();
    const taken = slotAhead(state, this.cap(), `${instance}:${stepId}`, instance, Date.now(), keepMs);
    if (taken) await this.save(state, []);
    return taken;
  }

  /** The check ended or waits for an approval, or its run ended while it waited. */
  async release(instance: string, stepId: string): Promise<void> {
    const state = await this.state();
    const granted = releaseSlot(state, this.cap(), `${instance}:${stepId}`, Date.now());
    await this.save(state, granted);
  }

  /** What the host holds now: for /budget and tests. */
  async inspect(): Promise<BudgetState & { readonly cap: number }> {
    return { ...await this.state(), cap: this.cap() };
  }

  override async alarm(): Promise<void> {
    const state = await this.state();
    const granted = expireSlots(state, this.cap(), slotLease, Date.now());
    await this.save(state, granted);
  }
}
