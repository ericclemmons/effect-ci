/**
 * A host's Container budget (COST-GUARD). Containers bill by the second whatever runs them, so a host
 * runs at most `EFFECT_CI_MAX_CONTAINERS` check Containers at once across all its runs: GitHub Free's
 * 20 concurrent jobs by default. A check past the cap waits on its run's event (`containerSlotEventType`)
 * until one frees; it never polls and never fails for it. The checks of main's runs get the next free slot,
 * the others follow in the order they asked. A check frees its slot when it ends
 * (`releaseCheck`), or while it waits for an approval, after which it queues again; a slot its run never freed (the run died) is reclaimed after `slotLease`.
 */

export interface SlotWaiter {
  readonly key: string;
  /** The waiting run's Workflow instance: told by event when its slot is granted. */
  readonly instance: string;
  /** Which of the check's requests this is, when not its first (`containerSlotEventType`). */
  readonly turn?: number;
  /** A check of main's merge queue, or of main's run of what landed: it goes before the others. */
  readonly main?: true;
}

export interface BudgetState {
  /** `until`: taken before its run asked (`slotAhead`), and free again then unless the run asks. */
  readonly leases: Record<string, { readonly instance: string; readonly at: number; readonly until?: number }>;
  readonly waiting: Array<SlotWaiter>;
}

export const emptyBudget = (): BudgetState => ({ leases: {}, waiting: [] });

/** GitHub Free's concurrent jobs: a check is one job. */
export const defaultMaxContainers = 20;

/** A check's longest life before its slot is reclaimed: a step's default timeout is 1 hour a command. */
export const slotLease = 3 * 60 * 60_000;

/** A slot for `key` now (true), or a place in the queue (false). Asking again changes nothing. */
export const acquireSlot = (state: BudgetState, cap: number, key: string, instance: string, now: number, turn = 1, main = false): boolean => {
  if (state.leases[key]) {
    if (state.leases[key].until) state.leases[key] = { instance, at: now };
    return true;
  }
  if (state.waiting.some(waiter => waiter.key === key)) return false;
  if (Object.keys(state.leases).length < cap && !state.waiting.length) {
    state.leases[key] = { instance, at: now };
    return true;
  }
  const place = main ? state.waiting.findIndex(waiter => !waiter.main) : -1;
  state.waiting.splice(place < 0 ? state.waiting.length : place, 0, { key, instance, ...(turn > 1 ? { turn } : {}), ...(main ? { main } : {}) });
  return false;
};

/** A slot for a check whose run will ask for it soon: only one that is free with nobody waiting. */
export const slotAhead = (state: BudgetState, cap: number, key: string, instance: string, now: number, keepMs: number): boolean => {
  if (state.leases[key] || state.waiting.length || Object.keys(state.leases).length >= cap) return false;
  state.leases[key] = { instance, at: now, until: now + keepMs };
  return true;
};

/** When a slot nobody freed is reclaimed. */
export const slotEnds = ({ at, until }: BudgetState["leases"][string], lease = slotLease) => until ?? at + lease;

/** Grants freed slots to waiters, in their order: the runs to tell. */
const grant = (state: BudgetState, cap: number, now: number): Array<SlotWaiter> => {
  const granted: Array<SlotWaiter> = [];
  while (state.waiting.length && Object.keys(state.leases).length < cap) {
    const next = state.waiting.shift()!;
    state.leases[next.key] = { instance: next.instance, at: now };
    granted.push(next);
  }
  return granted;
};

/** `key`'s check ended (or its run did, while it waited): its slot, or its place, is freed. */
export const releaseSlot = (state: BudgetState, cap: number, key: string, now: number): Array<SlotWaiter> => {
  delete state.leases[key];
  const index = state.waiting.findIndex(waiter => waiter.key === key);
  if (index >= 0) state.waiting.splice(index, 1);
  return grant(state, cap, now);
};

/** Slots held longer than `lease` (their run died without freeing them) are reclaimed. */
export const expireSlots = (state: BudgetState, cap: number, lease: number, now: number): Array<SlotWaiter> => {
  for (const [key, held] of Object.entries(state.leases)) if (now > slotEnds(held, lease)) delete state.leases[key];
  return grant(state, cap, now);
};

/** The event a waiting run's step waits on: types allow `[a-zA-Z0-9_-]` only, so the step id is hashed.
 * Each turn has its own: a grant nobody waited for never answers a later request. */
export const containerSlotEventType = (stepId: string, turn = 1): string => {
  let hash = 0x811c9dc5;
  for (const char of stepId) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return `slot-${hash.toString(16)}${turn > 1 ? `-${turn}` : ""}`;
};
