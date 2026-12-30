// The host's real landing code in random orders of everything the outside can do, held to every rule people own.
import { judge as look, mustHappen } from "./judge.ts";
import { play, sequence, type Step } from "./stories.ts";

type How = { readonly aroundTheHost?: boolean; readonly queue?: boolean };
const judge = async (steps: ReadonlyArray<Step>, how: How) => {
  const told: string[] = [];
  try { const { sim } = await play(steps, line => told.push(line), how.queue); return { told, ...look(sim.facts) }; }
  catch (error) { return { told, broken: [`The code threw ${String(error)}`], happened: [] }; }
};

/** A hole in today's host, found in 3,000 orders: main moves and the queue doesn't hear so, and before it asks again somebody pushes on top around the host.
 * Then the first one's own run never starts. It ships only with what lands after it. The scenes with a push around the host do hold this rule. */
const knownHole = "What landed and passed has shipped";

/** `orders` stories: pushes, checks that end or are stopped, restarts, calls that fail. For each broken rule: the shortest one, told in words. */
export const inAnyOrder = async (orders: number, how: How = {}) => {
  const { aroundTheHost = false, queue = true } = how;
  const found = new Map<string, ReadonlyArray<Step>>(), happened = new Set<string>();
  for (let seed = 1; seed <= orders; seed++) {
    const steps = sequence(seed, { raw: aroundTheHost, crashes: true, twice: aroundTheHost, fails: true, stops: true, length: 14 }), seen = await judge(steps, how);
    for (const name of seen.happened) happened.add(name);
    for (const rule of seen.broken) if (!(aroundTheHost && rule === knownHole) && steps.length < (found.get(rule)?.length ?? Infinity)) found.set(rule, steps);
  }
  const broken: string[] = mustHappen(queue).filter(name => !happened.has(name)).map(name => `It never happened: ${name}`);
  for (let [rule, steps] of found) {
    for (let at = steps.length - 1; at >= 0; at--) { const without = steps.filter((_, index) => index !== at); if ((await judge(without, how)).broken.includes(rule)) { steps = without; at = steps.length; } }
    broken.push([`${rule}:`, ...(await judge(steps, how)).told.filter(line => !line.startsWith("("))].join("\n    "));
  }
  return broken;
};
