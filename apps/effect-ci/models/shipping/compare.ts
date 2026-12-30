// The host has to do what the model does, also in stories nobody wrote down: the ways to the states that the model's walk finds.
// The tests play a few of them. To play as many as fit in a minute: node models/shipping/compare.ts 60
import { mock } from "node:test";
import { host } from "./host.ts";
import { everyState, model, say, told, type Command } from "./model.ts";

/** What happens has to come in the same order, but which run shows its end first is by chance. */
const sorted = (what: string) => { const all = what.split("; "), shows = (one: string) => one.startsWith("ShowsAs"); return [...all.filter((one) => !shows(one)), ...all.filter(shows).sort()].join("; "); };
/** Undefined, or the story up to where they differ. */
const differs = async (story: ReadonlyArray<Command>) => {
  const here = host(), there = model(), lines: string[] = [];
  for (const command of story) {
    const [is, should] = [told(await here.send(command)), told(await there.send(command))];
    lines.push(say(command));
    if (sorted(is) !== sorted(should)) return `${lines.join("; ")}: ${is}. The model says: ${should}`;
  }
  return undefined;
};
/** Always the same stories in the same order, from all over. `more`: whether to play another one. */
export const asTheModelDoes = async (more: (played: number) => boolean) => {
  const { ways } = everyState(), wrong: string[] = [];
  let played = 0;
  for (; played < ways.length && more(played); played++) { const found = await differs(ways[(played * 7919 + 4000) % ways.length]!); if (found) wrong.push(found); }
  return { played, of: ways.length, wrong };
};

if (import.meta.main) {
  for (const level of ["info", "warn", "error"] as const) mock.method(console, level, () => {});
  const until = Date.now() + Number(process.argv[2] ?? 60) * 1000;
  console.log(await asTheModelDoes(() => Date.now() < until));
}
