// What three people's terminals said while a real host landed their pushes (22 December, effect-ci 0.1.288): recorded.txt.
// Nobody can send that host anything any more. Its lines become the domain's events, and the rules judge them.
import { readFileSync } from "node:fs";
import { ChecksFailed, ChecksPassed, ChecksStarted, Deployed, Landed, Pushed, Refused, theStart } from "../../domain/landing-typed/landing.ts";
import type { Event } from "./contract.ts";

export const recorded = readFileSync(new URL("./recorded.txt", import.meta.url), "utf8").trimEnd().split("\n");

export const eventsOf = (lines: ReadonlyArray<string>): ReadonlyArray<Event> => {
  /** The host speaks of commits. Whose is it? */
  const whose = new Map<string, string>();
  return lines.flatMap((line): ReadonlyArray<Event> => {
    const [, change = "", said = ""] = /^\s*\S+ (\S+)\s+(.*)$/.exec(line) ?? [];
    const [, , onto = "", as = ""] = /^(?:checking|rebased) (\w+) on(?:to| main)? \(?(\w+)\)?(?:.* as (\w+))?/.exec(said) ?? [];
    if (as) whose.set(as, change);
    const [, commit] = /^(?:checking|rebased) (\w+)/.exec(said) ?? [];
    if (commit) whose.set(commit, change);
    if (said.startsWith("queued for main")) return [new Pushed({ change })];
    if (onto) return [new ChecksStarted({ change, onTopOf: whose.get(onto) ?? theStart })];
    if (/^✓ main \w+: checks passed/.test(said)) return [new ChecksPassed({ change })];
    if (/^✗ main \w+: checks failed/.test(said)) return [new ChecksFailed({ change })];
    if (said.startsWith("✓ main →")) return [new Landed({ change })];
    if (said.startsWith("✗ main was not updated")) return [new Refused({ change })];
    // Main's own run of it, over already: an earlier one had the same answer.
    if (/^✓ \w+ on main: /.test(said)) return [new Deployed({ change })];
    return [];
  });
};
