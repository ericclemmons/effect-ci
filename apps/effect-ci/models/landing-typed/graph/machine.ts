// "What if I just used a state machine?" The same landing, twice, without Alchemy. Tried, not used by anything.
import { createMachine } from "xstate";

// ── Everybody in line, as one plain function ────────────────────────────────

export type Change = { readonly name: string; readonly is: "checking" | "passed" | "failed" | "landed" | "deployed" | "refused" };
/** In the order they were pushed. */
export type Line = ReadonlyArray<Change>;
export type Move = { readonly type: "push" | "pass" | "fail" | "deploy"; readonly change: string } | { readonly type: "restart" };

const isWaiting = ({ is }: Change) => is === "checking" || is === "passed" || is === "failed";
/** Whoever is first and has a result leaves the line. Behind a broken one everybody is checked again. */
const settle = (line: Line): Line => {
  const at = line.findIndex(isWaiting), first = line[at];
  if (first?.is === "passed") return settle(line.map((change, i) => (i === at ? { ...change, is: "landed" } : change)));
  if (first?.is === "failed") return line.map((change, i) => (i === at ? { ...change, is: "refused" } : i > at ? { ...change, is: "checking" } : change));
  return line;
};
const move = (line: Line, name: string, from: Change["is"], to: Change["is"]) => settle(line.map((change) => (change.name === name && change.is === from ? { name, is: to } : change)));

export const landing = (line: Line, now: Move): Line => {
  switch (now.type) {
    case "push": return line.some(({ name }) => name === now.change) ? line : [...line, { name: now.change, is: "checking" }];
    case "pass": return move(line, now.change, "checking", "passed");
    case "fail": return move(line, now.change, "checking", "failed");
    case "deploy": return move(line, now.change, "landed", "deployed");
    case "restart": return line; // Nothing changes, or so we think.
  }
};

// ── One change, closer to what the code does ────────────────────────────────

/** Main moves first, and is written down second. `afterRestart`: what a restart in between leads to. The old host did "forgotten". */
export const oneChange = (afterRestart: "main moved" | "forgotten") => createMachine({
  initial: "not pushed",
  states: {
    "not pushed": { on: { push: "checking" } },
    checking: { on: { pass: "main moved", fail: "refused" } },
    "main moved": { on: { "write it down": "landed", restart: afterRestart } },
    landed: { on: { deploy: "deployed" } },
    deployed: { type: "final" },
    refused: { type: "final" },
    forgotten: {},
  },
});
