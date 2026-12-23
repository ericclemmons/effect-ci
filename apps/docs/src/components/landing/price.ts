import { pushes } from "./examples-table"
/** Dollars for 1,000 pushes like the ones of the use-case table's apps. */
const thousand = (of: (push: (typeof pushes)[number]) => number | undefined) => {
  const dollars = pushes.reduce((total, push) => total + (of(push) ?? NaN), 0) / pushes.length * 1000
  if (!(dollars > 0)) throw new Error("src/data/use-cases.json has a push without its price")
  return `$${dollars.toFixed(2)}`
}
export const perThousand = { github: thousand(({ github }) => github.dollars), low: thousand(({ effectCi }) => effectCi.dollarsLow), high: thousand(({ effectCi }) => effectCi.dollarsHigh) }
