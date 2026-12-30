// What three people's terminals said while a real host landed their pushes (22 December, effect-ci 0.1.288): recorded.txt.
// Nobody can send that host anything any more. Its lines become the domain's events, and the rules judge them.
import { readFileSync } from "node:fs";
import { AskedForAQueue, CameToMain, ChecksFailed, ChecksPassed, ChecksStarted, Deployed, HeardItLanded, Landed, MainMoved, Pushed, Refused, theStart } from "../../domain/landing/landing.ts";
import type { Event } from "./contract.ts";

export const recorded = readFileSync(new URL("./recorded.txt", import.meta.url), "utf8").trimEnd().split("\n");

export const eventsOf = (lines: ReadonlyArray<string>): ReadonlyArray<Event> => {
  /** The host speaks of commits by a hash. What does the domain call them, and which one does each change wait for? */
  const called = new Map<string, string>(), waits = new Map<string, string>();
  return [new AskedForAQueue(), ...lines.flatMap((line): ReadonlyArray<Event> => {
    const [, change = "", said = ""] = /^\s*\S+ (\S+)\s+(.*)$/.exec(line) ?? [], commit = waits.get(change) ?? "", onTopOf = commit.slice(`${change} on `.length);
    const [, pushed, onto, rebased = pushed] = /^(?:checking|rebased) (\w+) on(?:to| main)? \(?(\w+)\)?(?:.* as (\w+))?/.exec(said) ?? [];
    if (rebased && onto) {
      const now = `${change} on ${called.get(onto) ?? theStart}`;
      called.set(rebased, now); waits.set(change, now);
      return [new ChecksStarted({ commit: now })];
    }
    if (said.startsWith("queued for main")) return [new Pushed({ change })];
    if (/^✓ main \w+: checks passed/.test(said)) return [new ChecksPassed({ commit })];
    if (/^✗ main \w+: checks failed/.test(said)) return [new ChecksFailed({ commit })];
    if (said.startsWith("✓ main →")) return [new Landed({ change, commit, mainWas: onTopOf }), new MainMoved({ to: commit }), new CameToMain({ change, by: "its own push" }), new HeardItLanded({ change, about: commit, onTopOf })];
    if (said.startsWith("✗ main was not updated")) return [new Refused({ change, why: "its checks failed", about: commit, onTopOf })];
    // Main's own run of it, over already: an earlier one had the same answer.
    if (/^✓ \w+ on main: /.test(said)) return [new Deployed({ commit })];
    return [];
  })];
};
