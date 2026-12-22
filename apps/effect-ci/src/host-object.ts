import { landedOn, type LandedTaskResults } from "./task-cache.ts";
import type { LandedFrom } from "./artifacts-push.ts";
import { DurableObject } from "cloudflare:workers";
import { acquireSlot, containerSlotEventType, defaultMaxContainers, emptyBudget, expireSlots, releaseSlot, slotLease,
  type BudgetState, type SlotWaiter } from "./container-budget.ts";
import { addUsage, budgetNotice, budgetStatus, currentSpend, parseBudget, type Spend } from "./spend.ts";
import type { BudgetStatus } from "../budget.ts";
import type { ContainerUsage } from "@effect-ci/cloudflare/container-meter";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import type { DependencyChoice, DependencyImage } from "./dependency-image.ts";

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

/** The host's one Object (`hostObject`, named "host"): check receipts, the run index
 * and built images, and the Container budget (container-budget.ts). Receipts' integrity
 * comes from the host's signature, not from this store. Receipts are `${repo}/` keys; everything
 * else is a `#` key, so none collide. */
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
  async setLanded(repo: string, branch: string, revision: string, from?: LandedFrom): Promise<void> {
    const landings = `#landings/${repo}/${branch}`;
    const closed = from?.run === undefined ? undefined : await this.ctx.storage.get<number>(`#task-results/${from.run}`);
    const results = landedOn(await this.landedTaskResults(repo, branch), from?.base);
    await this.ctx.storage.put({ [`#landed-task-results/${repo}/${branch}`]:
      [{ commit: revision, ...(closed === undefined ? {} : { run: from!.run!, closed }) }, ...results.filter(({ commit }) => commit !== revision)].slice(0, 20), [`#landed/${repo}/${branch}/${revision}`]: Date.now(),
      [landings]: [revision, ...(await this.landings(repo, branch)).filter(other => other !== revision)].slice(0, 100) });
  }
  /** A merge-queue run passed every check: the task results it stored until now count once its commit
   * lands (task-cache.ts), and nothing stored later does. */
  async closeTaskResults(run: string): Promise<void> {
    if (await this.ctx.storage.get(`#task-results/${run}`) === undefined) await this.ctx.storage.put(`#task-results/${run}`, Date.now());
  }
  /** The last commits that landed one on another, newest first, each with the run that led to it. */
  async landedTaskResults(repo: string, branch: string): Promise<ReadonlyArray<LandedTaskResults>> {
    return await this.ctx.storage.get<ReadonlyArray<LandedTaskResults>>(`#landed-task-results/${repo}/${branch}`) ?? [];
  }
  /** The last of them, newest first: a queued commit's checks reuse what these passed. */
  async landings(repo: string, branch: string): Promise<ReadonlyArray<string>> {
    return await this.ctx.storage.get<ReadonlyArray<string>>(`#landings/${repo}/${branch}`) ?? [];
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
  /** The Git objects a repository's last dependency key was made from (dependency-image.ts rememberedSource), as JSON. */
  async dependencyObjects(repo: string): Promise<string | undefined> {
    return this.ctx.storage.get<string>(`#dependencies-objects/${repo}`);
  }
  async setDependencyObjects(repo: string, objects: string): Promise<void> {
    await this.ctx.storage.put(`#dependencies-objects/${repo}`, objects);
  }
  // Each repository's dependency image (dependency-image.ts): the current one, and replaced ones to delete.
  async dependencyImage(repo: string): Promise<DependencyImage | undefined> {
    return this.ctx.storage.get<DependencyImage>(`#dependencies/${repo}`);
  }
  /** `image` is the repository's now. The one it replaces is deleted by a later build: running checks may still start from it. */
  async setDependencyImage(repo: string, image: NonNullable<DependencyImage["image"]>, now: number): Promise<void> {
    const previous = (await this.dependencyImage(repo))?.image;
    // By name, its registry tag: built again, a name is one tag, now of the new image.
    if (previous && previous.name !== image.name) await this.ctx.storage.put(`#dependencies-unused/${previous.name}`, now);
    await this.ctx.storage.delete(`#dependencies-unused/${image.name}`);
    await this.ctx.storage.put(`#dependencies/${repo}`, { image } satisfies DependencyImage);
  }
  /** A failed build is recorded, and changes nothing else: the image in use stays. */
  async failDependencyImage(repo: string, failed: NonNullable<DependencyImage["failed"]>): Promise<void> {
    await this.ctx.storage.put(`#dependencies/${repo}`, { ...await this.dependencyImage(repo), failed } satisfies DependencyImage);
  }
  /** What the merge queue's run of `revision` started from: the landed run starts from it too. */
  async setQueuedDependencies(slot: string, revision: string, choice: DependencyChoice): Promise<void> {
    const queued = await this.ctx.storage.get<ReadonlyArray<readonly [string, DependencyChoice]>>(`#dependencies-queued/${slot}`) ?? [];
    await this.ctx.storage.put(`#dependencies-queued/${slot}`, [[revision, choice] as const, ...queued.filter(([other]) => other !== revision)].slice(0, 100));
  }
  async queuedDependencies(slot: string, revision: string): Promise<DependencyChoice | undefined> {
    return (await this.ctx.storage.get<ReadonlyArray<readonly [string, DependencyChoice]>>(`#dependencies-queued/${slot}`))?.find(([queued]) => queued === revision)?.[1];
  }
  /** Records the CI.image a landing used, and says whether the landing before it used the same one (or there was none). */
  async landsSameImage(slot: string, name: string): Promise<boolean> {
    const last = await this.ctx.storage.get<string>(`#dependencies-base/${slot}`);
    if (last !== name) await this.ctx.storage.put(`#dependencies-base/${slot}`, name);
    return last === undefined || last === name;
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
    const oldest = Math.min(...Object.values(state.leases).map(lease => lease.at));
    if (Number.isFinite(oldest)) await this.ctx.storage.setAlarm(oldest + slotLease + 1000);
    else await this.ctx.storage.deleteAlarm();
    for (const waiter of granted) await this.notify(waiter);
  }

  /** A granted run is told by event; a run that is gone frees the slot again. */
  private async notify(waiter: SlotWaiter): Promise<void> {
    const stepId = waiter.key.slice(waiter.instance.length + 1);
    try {
      const workflow = (this.ctx.exports as unknown as { EffectCIWorkflow: Workflow }).EffectCIWorkflow;
      await (await workflow.get(waiter.instance)).sendEvent({ type: containerSlotEventType(stepId), payload: {} });
      console.info("[container-budget] granted", waiter);
    } catch (error) {
      console.warn("[container-budget] run gone, freeing its slot", { ...waiter, error: String(error) });
      await this.release(waiter.instance, stepId);
    }
  }

  /** A slot for this run's check now, or false: the run then waits for `containerSlotEventType(stepId)`. */
  async acquire(instance: string, stepId: string): Promise<boolean> {
    const state = await this.state();
    const granted = acquireSlot(state, this.cap(), `${instance}:${stepId}`, instance, Date.now());
    await this.save(state, []);
    if (!granted) console.info("[container-budget] waiting", { instance, stepId, held: Object.keys(state.leases).length, cap: this.cap() });
    return granted;
  }

  /** The check ended, or its run did while it waited. */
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
