/**
 * What a host's Containers have cost this billing month, and its budget (`ci setup --budget`).
 * The host counts for itself, from each Container's reports (container-meter.ts): it holds no
 * credential that reads Cloudflare's usage. Everything else on the bill is left out: Artifacts,
 * Workers, Durable Objects and the plan. New runs stop at the budget; whatever started finishes.
 */
import { instanceSize, type ContainerUsage } from "@effect-ci/cloudflare/container-meter";
import { billingMonth } from "./billing-month.ts";
import { budgetChange, budgetCommand } from "./budget-change.ts";
import type { Budget, BudgetStatus } from "../budget.ts";

/** Dollars per GiB-second, vCPU-second and GB-second (developers.cloudflare.com/containers/pricing). */
const memoryRate = 0.0000025, cpuRate = 0.00002, diskRate = 0.00000007;
/** Busy vCPUs of a Container that didn't say: a little over what this repository's checks used. */
const assumedCpus = 2.2;

export const usageCost = ({ seconds, cpuSeconds, instance }: Pick<ContainerUsage, "seconds" | "cpuSeconds" | "instance">): number => {
  const { vcpu, memoryMib, diskMb } = instanceSize(instance);
  const cpu = Math.min(cpuSeconds ?? assumedCpus * seconds, vcpu * seconds);
  return seconds * memoryMib / 1024 * memoryRate + cpu * cpuRate + seconds * diskMb / 1000 * diskRate;
};

export interface Spend {
  /** When this billing month began, and on which day of the month they do. */
  readonly start: number;
  readonly day: number;
  /** Counting since: later than `start` on a host that first counted during the month. */
  readonly since: number;
  /** Stopped Containers, in dollars. */
  closed: number;
  /** Running ones, by their last report. */
  readonly open: Record<string, { readonly at: number; readonly dollars: number }>;
}

/** A Container that hasn't reported for this long is gone: its last report stands. */
const lost = 3 * 60 * 60_000;

/** `spend` as of `now`: a new month starts at nothing. */
export const currentSpend = (spend: Spend | undefined, now: number, day: number): Spend => {
  const { start } = billingMonth(now, day);
  if (!spend) return { start, day, since: now, closed: 0, open: {} };
  if (spend.start < billingMonth(now, spend.day).start) return { start, day, since: start, closed: 0, open: {} };
  // The billing day was only learned now (the first `--budget`): what was counted so far stays.
  return spend.day === day ? spend : { ...spend, start, day };
};

/** Counts a report. A running Container costs at least its first minute, so ones just started are seen. */
export const addUsage = (spend: Spend, usage: ContainerUsage, now: number): void => {
  const dollars = usageCost(usage.done ? usage : { ...usage, seconds: Math.max(60, usage.seconds) });
  delete spend.open[usage.id];
  if (usage.done) spend.closed += dollars;
  else spend.open[usage.id] = { at: now, dollars };
  for (const [id, container] of Object.entries(spend.open)) if (now - container.at > lost) {
    spend.closed += container.dollars;
    delete spend.open[id];
  }
};

/** Reads `EFFECT_CI_BUDGET` or `EFFECT_CI_FIRST_BUDGET`. */
export const parseBudget = (text: string | undefined): Budget | undefined => {
  if (!text) return undefined;
  try {
    const { dollars, day } = JSON.parse(text) as Budget;
    if ((dollars === "off" || (typeof dollars === "number" && dollars > 0)) && (day === undefined || (Number.isInteger(day) && day >= 1 && day <= 31))) return { dollars, ...(day ? { day } : {}) };
  } catch { /* below */ }
  console.error("[budget] The budget isn't readable, so nothing is limited. Set it again: ci setup --budget <dollars>");
  return undefined;
};

export const budgetStatus = (spend: Spend | undefined, budget: Budget | undefined, now: number): BudgetStatus => {
  const day = budget?.day ?? 1, { closed, open, since } = currentSpend(spend, now, day);
  return { ...(budget ? { budget: budget.dollars } : {}), used: closed + Object.values(open).reduce((sum, { dollars }) => sum + dollars, 0),
    since, resets: billingMonth(now, day).end, ...(budget?.day ? {} : { calendar: true }) };
};

export const shortDate = (time: number) => new Date(time).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** What a push says: nothing below 80% of the budget, then a warning, then why nothing new starts. */
export const budgetNotice = ({ budget, used, resets }: BudgetStatus, host = "effect-ci"): { readonly refused?: string; readonly lines: ReadonlyArray<string> } => {
  if (typeof budget !== "number" || used < budget * 0.8) return { lines: [] };
  const estimate = "(the host's own estimate, not Cloudflare's bill)", change = budgetChange(budgetCommand(host, budget), budget);
  if (used < budget) return { lines: [`$${used.toFixed(2)} of this month's $${budget} budget is used ${estimate}. At $${budget} no new checks start until ${shortDate(resets)}.`, change] };
  const refused = `this month's $${budget} budget is used`;
  return { refused, lines: [`✗ not run: ${refused} ${estimate}. It resets ${shortDate(resets)}.`, change] };
};
