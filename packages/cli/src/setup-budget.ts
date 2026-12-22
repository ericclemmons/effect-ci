// `ci setup --budget`: what a person types and reads. The budget itself is apps/effect-ci/budget.ts.
import { budgetChange } from "@effect-ci/app/budget-change"
import type { HostBudget } from "@effect-ci/app/budget"

export type { HostBudget }

/** `--budget`: dollars a month, or off. */
export const parseBudget = (value: string): number | "off" => {
  if (value === "off") return "off"
  const dollars = Number(value.replace(/^\$/, ""))
  if (!/^\$?\d+(\.\d{1,2})?$/.test(value) || dollars <= 0) throw Error("--budget takes dollars a month, such as 25, or off")
  return dollars
}

const day = (time: number) => new Date(time).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
const amount = (value: number | "off" | "none") => typeof value === "number" ? `$${value} a month` : value

/** The host's budget, what is used of it, and how to change it. */
export const budgetText = ({ budget, was, used, since, resets, calendar, change }: HostBudget): string => {
  const note = was === undefined ? "" : ` (was ${amount(was)})`
  return [
    budget === undefined && used === undefined ? "Budget: not read: the host didn't answer this computer."
      : typeof budget === "number" ? `Budget: ${amount(budget)}${note}. At $${Number((budget * 0.8).toFixed(2))} pushes warn; at $${budget} new ones are refused.`
      : `Budget: ${budget ?? "none"}${note}.`,
    ...(used === undefined || since === undefined || resets === undefined ? []
      : [`Used:   $${used.toFixed(2)} since ${day(since)}, by this host's Containers (its own estimate, not Cloudflare's bill). Resets ${day(resets)}.`,
        ...(calendar ? ["        It counts calendar months: the account's billing day isn't known."] : [])]),
    budgetChange(change, budget),
  ].join("\n")
}
