// The host's real landing code in random orders of everything the outside can do, held to every rule people own.
import { canHappen } from "../../domain/landing/rules.ts";
import { look } from "./judge.ts";
import { play, sequence, type Step } from "./stories.ts";

const judge = async (steps: ReadonlyArray<Step>, aroundTheHost: boolean) => {
  const told: string[] = [];
  try { const { sim } = await play(steps, line => told.push(line)); return { told, ...look(sim.facts, aroundTheHost) }; }
  catch (error) { return { told, broken: [`The code threw ${String(error)}`], happened: [] }; }
};

/** `orders` stories: pushes, checks that end or are stopped, restarts, calls that fail. For each broken rule: the shortest one, told in words. */
export const inAnyOrder = async (orders: number, aroundTheHost = false) => {
  const found = new Map<string, ReadonlyArray<Step>>(), happened = new Set<string>();
  for (let seed = 1; seed <= orders; seed++) {
    const steps = sequence(seed, { raw: aroundTheHost, crashes: true, twice: aroundTheHost, fails: true, stops: true, length: 14 }), seen = await judge(steps, aroundTheHost);
    for (const name of seen.happened) happened.add(name);
    for (const rule of seen.broken) if (steps.length < (found.get(rule)?.length ?? Infinity)) found.set(rule, steps);
  }
  const broken: string[] = Object.keys(canHappen).filter(name => !happened.has(name)).map(name => `It never happened: ${name}`);
  for (let [rule, steps] of found) {
    for (let at = steps.length - 1; at >= 0; at--) { const without = steps.filter((_, index) => index !== at); if ((await judge(without, aroundTheHost)).broken.includes(rule)) { steps = without; at = steps.length; } }
    broken.push([`${rule}:`, ...(await judge(steps, aroundTheHost)).told.filter(line => !line.startsWith("("))].join("\n    "));
  }
  return broken;
};
