import { pushes, useCases } from "./examples-table"
/** Dollars for 1,000 pushes like the ones of the use-case table's apps. */
const thousand = (of: (push: (typeof pushes)[number]) => number | undefined) => {
  const dollars = pushes.reduce((total, push) => total + (of(push) ?? NaN), 0) / pushes.length * 1000
  if (!(dollars > 0)) throw new Error("src/data/use-cases.json has a push without its price")
  // The text rounds: whole dollars from $10, ten cents below. The small print has the exact price.
  return { dollars, exact: `$${dollars.toFixed(2)}`, about: `$${dollars < 10 ? (Math.round(dollars * 10) / 10).toFixed(2) : Math.round(dollars)}` }
}
export const perThousand = { github: thousand(({ github }) => github.dollars), low: thousand(({ effectCi }) => effectCi.dollarsLow), high: thousand(({ effectCi }) => effectCi.dollarsHigh) }
/** What GitHub bills a minute, from the table's own runs. */
const minute = [...new Set(useCases.flatMap(({ rows }) => rows).map(({ github }) => +(github!.dollars! / github!.billedMinutes!).toFixed(6)))]
if (minute.length !== 1) throw new Error("src/data/use-cases.json bills GitHub's minutes at different prices")
/** 1,000 pushes that GitHub Actions starts: one job of theirs, under a minute, and our checks. */
const together = [perThousand.low, perThousand.high].map(({ exact }) => Math.round(Number(exact.slice(1)) + minute[0]! * 1000))
export const withJob = `$${together[0]} to $${together[1]}`
/** The three ways side by side, the cheapest first: what 1,000 pushes cost. `up`: from the least to the most Cloudflare can bill. */
const low = perThousand.low.dollars, high = perThousand.high.dollars, job = minute[0]! * 1000, all = perThousand.github.dollars
const part = (kind: "ours" | "up" | "theirs", from: number, to: number) => ({ kind, from, to })
export const ways = [
  { price: `${perThousand.low.about} to ${perThousand.high.about}`, to: high, parts: [part("ours", 0, low), part("up", low, high)] },
  { price: withJob, to: high + job, parts: [part("theirs", 0, job), part("ours", job, job + low), part("up", job + low, job + high)] },
  { price: perThousand.github.about, to: all, parts: [part("theirs", 0, all)] },
]
