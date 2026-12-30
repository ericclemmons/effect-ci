// The host's real landing code. It knows nothing of the domain: this file does to it what a command says.
// world.ts plays what it talks to, and writes down the domain's events. LANDING_SRC picks another version of the host.
import type { Start } from "./contract.ts";
import { connect } from "./stories.ts";
import { Sim } from "./world.ts";

export const host: Start = ({ queue, trouble }) => {
  const sim = new Sim(false, queue), start = sim.head, pushed = new Map<string, { readonly commit: string; readonly file: string }>();
  let went: string | undefined;
  connect(sim);
  const { atCall = 0, what = "", in: where = "queue" } = trouble ?? {}, how = what === "fails" ? "before" : "after";
  if (what === "restart") sim[where === "queue" ? "dieQueue" : "dieStep"] = atCall;
  else if (what) sim[where === "queue" ? "failQueue" : "failStep"] = { at: atCall, how };

  const heard = () => { if (sim.last) went ??= `${sim.last}${what === "restart" ? " was its last call before a restart" : ""}`; sim.last = ""; };
  /** Everybody who can be answered now is, and no check ends meanwhile. */
  const untilNothingMoves = async () => {
    for (let known = -1; known !== sim.facts.length;) {
      known = sim.facts.length;
      for (let turn = 0; turn < 3; turn++) { await sim.tick(); await sim.hear(); }
    }
    heard();
  };
  const running = (change: string) => sim.running().filter((id) => { const { params } = sim.runs.get(id)!; return !!params.queue === queue && sim.changeOf(params.revision) === change; });
  /** One with a question in it asks first, and then goes on. */
  const finish = async (change: string, turns = 2) => { for (const run of running(change)) for (let turn = 0; turn < turns && sim.running().includes(run); turn++) await sim.finish(run); };

  return {
    send: async (command) => {
      switch (command._tag) {
        case "PushToMain": {
          const { change, onTopOf, sameLineAs } = command, on = onTopOf && pushed.get(onTopOf);
          if (pushed.has(change) || onTopOf && !on) break;
          // A change is a file it writes. Who changes the same line writes the same one.
          const file = (sameLineAs && pushed.get(sameLineAs)?.file) ?? ["a", "b", "c", "d"][pushed.size]!;
          pushed.set(change, { commit: "", file });
          pushed.set(change, { file, commit: await sim.push(change, file, `by ${change}`, on ? on.commit : start, start) });
          break;
        }
        case "FinishChecks": {
          const { change, result, onlyWith } = command;
          sim.ends.set(change, (commit) => result === "failed" && onlyWith && !commit.split(" on ").includes(onlyWith) ? "passed" : result);
          await finish(change);
          break;
        }
        case "StopChecks": sim.ends.set(command.change, () => "stopped"); for (const run of running(command.change)) sim.stop(run); break;
        case "AskAPerson": sim.asks.add(command.change); await finish(command.change, 1); break;
        case "SayYes": await finish(command.change); break;
        case "PushAroundTheHost": {
          const file = ["a", "b", "c", "d"][pushed.size]!;
          sim.raw(command.change, file, `by ${command.change}`);
          pushed.set(command.change, { commit: sim.head, file });
          break;
        }
        case "HostHearsOfIt": for (let late = sim.undelivered(); late.length; late = sim.undelivered()) await sim.deliver(late[0]!);
      }
      await untilNothingMoves();
    },
    settle: async () => { await sim.settle(); heard(); },
    seen: () => sim.facts,
    wentWrong: () => went,
  };
};
