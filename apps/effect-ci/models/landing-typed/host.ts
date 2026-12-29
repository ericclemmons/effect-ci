// The host's real landing code. It knows nothing of the domain: this file translates, both ways.
// ../landing/world.ts plays what it talks to (Git storage, runs, records), in memory. LANDING_SRC picks another version of it.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { ChecksFailed, ChecksPassed, ChecksStarted, Deployed, Landed, Pushed, Refused, theStart } from "../../domain/landing-typed/landing.ts";
import { connect } from "../landing/stories.ts";
import { Sim } from "../landing/world.ts";
import type { Event, Implementation } from "./contract.ts";

/** Its log calls a commit `search on login on A`. A is what main was at the start. */
const nameOf = (commit: string) => { const [name = "A"] = commit.split(" on "); return name === "A" ? theStart : name; };

// The same story must always go the same way: the clock stands still, and hashing and compression don't run on another thread.
Date.now = () => 1_800_000_000_000;
crypto.subtle.digest = async (_, bytes) => new Uint8Array(createHash("sha1").update(new Uint8Array(bytes as ArrayBuffer)).digest()).buffer;
globalThis.CompressionStream = class extends TransformStream<BufferSource, Uint8Array<ArrayBuffer>> {
  constructor() { super({ transform: (bytes, out) => out.enqueue(new Uint8Array(deflateSync(bytes as Uint8Array))) }); }
};

export const host = (): Implementation => {
  const sim = new Sim(), start = sim.head, before = sim.facts.length, wrong: string[] = [];
  connect(sim);

  const untilNothingMoves = async () => {
    for (let known = -1; known !== sim.facts.length;) {
      known = sim.facts.length;
      for (let turn = 0; turn < 3; turn++) { await sim.tick(); await sim.hear(); }
    }
  };
  /** The ones that count: its newest. Those from before somebody ahead was refused may still run. */
  const checksOf = (change: string) => [...sim.runs].filter(([, { params }]) => params.queue && sim.changeOf(params.revision) === change).at(-1)?.[0];

  return {
    // The domain's commands, done to the host.
    send: async (command, trouble) => {
      if (trouble?.what === "restart") sim.dieQueue = trouble.atCall;
      else if (trouble) sim.failQueue = { at: trouble.atCall, how: trouble.what === "fails" ? "before" : "after" };
      if (command._tag === "PushToMain") {
        if (!sim.pushes.some(({ name }) => name === command.change)) await sim.push(command.change, `${command.change}.txt`, "new", start);
      } else {
        const run = checksOf(command.change);
        if (run && sim.running().includes(run)) await sim.finish(run, command.result === "passed");
      }
      await untilNothingMoves();
      if (sim.last) wrong.push(sim.last.includes(" failed") ? sim.last : `the host restarted right after ${sim.last}`);
      sim.last = "";
    },
    // What the host did, in the domain's events.
    seen: () => sim.facts.slice(before).flatMap(({ id, event }): ReadonlyArray<Event> => {
      const change = nameOf(id);
      switch (event._tag) {
        case "Pushed": return [new Pushed({ change })];
        case "Checked": return id.endsWith("that time") ? []
          : event.found === "it passed" ? [new ChecksPassed({ change })]
          : event.found === "it did not pass" ? [new ChecksFailed({ change })]
          : [new ChecksStarted({ change, onTopOf: nameOf(String(event.onto)) })];
        case "Landed": return [new Landed({ change })];
        case "Shipped": return [new Deployed({ change })];
        case "Heard": return event.answer === "it landed" ? [] : [new Refused({ change })];
        default: return [];
      }
    }),
    wentWrong: () => wrong,
  };
};
