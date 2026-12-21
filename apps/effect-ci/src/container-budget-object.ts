import { DurableObject } from "cloudflare:workers";
import { acquireSlot, containerSlotEventType, defaultMaxContainers, emptyBudget, expireSlots, releaseSlot, slotLease,
  type BudgetState, type SlotWaiter } from "./container-budget.ts";

interface BudgetEnvironment {
  readonly EFFECT_CI_MAX_CONTAINERS?: string;
}

/** One per host ("budget"): the check Containers its runs may run at once (container-budget.ts). */
export class ContainerBudget extends DurableObject<BudgetEnvironment> {
  private cap(): number {
    const value = Number(this.env.EFFECT_CI_MAX_CONTAINERS);
    return Number.isInteger(value) && value >= 1 && value <= 1000 ? value : defaultMaxContainers;
  }

  private async state(): Promise<BudgetState> {
    return (await this.ctx.storage.get<BudgetState>("budget")) ?? emptyBudget();
  }

  /** Saves the budget, arms the reclaim alarm while any slot is held, and tells granted runs. */
  private async save(state: BudgetState, granted: ReadonlyArray<SlotWaiter>): Promise<void> {
    await this.ctx.storage.put("budget", state);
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
