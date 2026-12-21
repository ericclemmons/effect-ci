import { DurableObject } from "cloudflare:workers";
import { acquireSlot, containerSlotEventType, defaultMaxContainers, emptyBudget, expireSlots, releaseSlot, slotLease,
  type BudgetState, type SlotWaiter } from "./container-budget.ts";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import type { CheckReads } from "@effect-ci/cloudflare";
import type { PlannedCheck } from "./standalone-program.ts";
import type { DependencyImage } from "./dependency-image.ts";
import type { WorkflowManifest } from "./plan-manifest.ts";
import { putManifest, type ManifestStorage } from "./manifest-ttl.ts";

/** A plan a host run made, and the checkout paths it read. */
export interface PlanEntry {
  readonly commit: string;
  readonly reads: CheckReads;
  readonly checks: ReadonlyArray<PlannedCheck>;
}
// Distinct plans per project, newest first: one per live set of inputs (branches).
const maximumPlans = 5;

// Keep the newest receipts per check: a check rarely has more live input sets than branches.
const maximumReceipts = 5;

interface HostEnvironment {
  readonly EFFECT_CI_MAX_CONTAINERS?: string;
}

/** The host's one Object (`hostObject`, named "host"): check receipts, the run index, plans,
 * manifests and built images, and the Container budget (container-budget.ts). Receipts' integrity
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
  async setLanded(repo: string, branch: string, revision: string): Promise<void> {
    await this.ctx.storage.put(`#landed/${repo}/${branch}/${revision}`, Date.now());
  }

  // Plans (standalone-worker.ts planCache). `#plan/` keys never collide either.
  async plans(repo: string, key: string): Promise<ReadonlyArray<PlanEntry>> {
    return (await this.ctx.storage.get<ReadonlyArray<PlanEntry>>(`#plan/${repo}/${key}`)) ?? [];
  }
  async addPlan(repo: string, key: string, entry: PlanEntry): Promise<void> {
    const existing = await this.plans(repo, key);
    const same = JSON.stringify([entry.reads, entry.checks]);
    await this.ctx.storage.put(`#plan/${repo}/${key}`,
      [entry, ...existing.filter(plan => JSON.stringify([plan.reads, plan.checks]) !== same)].slice(0, maximumPlans));
  }

  // Workflow manifests by commit (plan-manifest.ts). `#manifest/` keys never collide either.
  async manifest(repo: string, key: string): Promise<WorkflowManifest | undefined> {
    return this.ctx.storage.get<WorkflowManifest>(`#manifest/${repo}/${key}`);
  }
  async setManifest(repo: string, key: string, manifest: WorkflowManifest): Promise<void> {
    // Kept 14 days: a miss makes it again (manifest-ttl.ts).
    await putManifest(this.ctx.storage as unknown as ManifestStorage, `#manifest/${repo}/${key}`, manifest, Date.now());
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
    const previous = (await this.dependencyImage(repo))?.image;
    // Setup's build finished after main's own: main's stays.
    if (image.temporary && previous && !previous.temporary) { await this.ctx.storage.put(`#dependencies-replaced/${image.ref}`, now); return; }
    if (previous && previous.ref !== image.ref) await this.ctx.storage.put(`#dependencies-replaced/${previous.ref}`, now);
    await this.ctx.storage.delete(`#dependencies-replaced/${image.ref}`);
    await this.ctx.storage.put(`#dependencies/${repo}`, { image } satisfies DependencyImage);
  }
  /** A failed build is recorded, and changes nothing else: the image in use stays. */
  async failDependencyImage(repo: string, failed: NonNullable<DependencyImage["failed"]>): Promise<void> {
    await this.ctx.storage.put(`#dependencies/${repo}`, { ...await this.dependencyImage(repo), failed } satisfies DependencyImage);
  }
  /** Replaced dependency images replaced before `before`. */
  async replacedDependencyImages(before: number): Promise<ReadonlyArray<string>> {
    return [...await this.ctx.storage.list<number>({ prefix: "#dependencies-replaced/" })]
      .filter(([, replacedAt]) => replacedAt < before).map(([key]) => key.slice("#dependencies-replaced/".length));
  }
  async forgetDependencyImage(ref: string): Promise<void> {
    await this.ctx.storage.delete(`#dependencies-replaced/${ref}`);
  }
  async forgetImage(name: string): Promise<void> {
    await this.ctx.storage.delete(`#image/${name}`);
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
