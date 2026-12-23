import price from "../../data/price.json"
/** The low end of what the race's two pull requests save, rounded down to tens. */
export const cheaper = Math.floor((1 - price.effectCi.dollarsHigh / price.github.dollars) * 10) * 10
if (!(cheaper > 0)) throw new Error("Effect CI isn't cheaper by src/data/price.json")
