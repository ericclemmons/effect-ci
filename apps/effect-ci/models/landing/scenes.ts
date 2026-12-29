// Plays a scene of ../../domain/landing/scenes.ts: on the model, on the host's real code, and on that code while something goes wrong.
import * as InMemory from "@alchemy.run/domain/InMemory";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Scene } from "../../domain/landing/scenes.ts";
import { look } from "./judge.ts";
import * as Machine from "./machine.ts";
import { connect } from "./stories.ts";
import { Sim } from "./world.ts";

type Seen = { onMain: ReadonlyArray<string>; shipped: ReadonlyArray<string>; refused: ReadonlyArray<string>; broken: ReadonlyArray<string> };
/** `search on login on A`, as the list login, search. */
const list = (head: string) => head.split(" on ").filter(name => name !== "nothing" && name !== "A").reverse();

/** What a scene says of a change, wherever it says it: a commit has its content from the start. */
const changesIn = ({ happens }: Scene) => {
  const said = happens.map(([what]) => what), changes = new Map<string, { readonly on?: string; readonly sameLine?: string; readonly around: boolean; readonly fails: boolean; readonly stopped: boolean; readonly asks: boolean; readonly failsWith?: string }>();
  for (const what of said) {
    const [, change, on, sameLine, around] = /^\w+ pushes (.+?)(?: on top of (.+)|, to the same line as (.+)|( around the host))?$/.exec(what) ?? [];
    if (!change) continue;
    const failsWith = said.find(each => each.startsWith(`${change} fails, with `))?.slice(`${change} fails, with `.length, -" in it".length);
    changes.set(change, { ...(on ? { on } : {}), ...(sameLine ? { sameLine } : {}), ...(failsWith ? { failsWith } : {}), around: !!around, fails: said.includes(`${change} fails` as never), stopped: said.includes(`somebody stops the checks of ${change}` as never), asks: said.includes(`${change} asks a person` as never) });
  }
  return changes;
};
/** How the scene ends. */
const endOf = ({ happens }: Scene) => {
  const then = happens.flatMap(([, ...then]) => then as ReadonlyArray<string>);
  return { onMain: then.flatMap(what => what.endsWith(" lands") ? [what.slice(0, -" lands".length)] : []), refused: then.filter(what => what.includes(" is refused")) };
};
const refusal = (change: string, answer: string) => answer === "it did not pass" ? [`${change} is refused`] : answer === "it conflicts with main" ? [`${change} is refused: ${answer}`] : [];

/** The model, with somebody outside who runs the checks. It checks one change at a time, so only how it ends is the same. It knows no way around the host: there, everybody stands in line. */
export const onTheModel = (scene: Scene): Promise<Seen> => {
  const platform = InMemory.make({ manual: true }), layers = Layer.mergeAll(Machine.SomebodysTurnLive, Machine.CheckTheNextLive, Machine.ShipWhatLandedLive), pushed = changesIn(scene);
  const says = (change: string, onto: string) => {
    const { fails, stopped, failsWith, on, sameLine } = pushed.get(change)!, there = (other?: string) => !!other && list(onto).includes(other);
    return fails || stopped || failsWith && (there(failsWith) || on === failsWith) ? "it did not pass" : there(sameLine) ? "it conflicts with main" : "it passed";
  };
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const pushing = yield* Machine.Pushing, deciding = yield* Machine.Deciding, changes = yield* Machine.Change, candidates = yield* Machine.Candidate, main = yield* Machine.Main;
    for (const change of pushed.keys()) yield* pushing.send(new Machine.PushIt({ branch: "main", change }));
    const all = () => Effect.forEach([...new Set(platform.control.commits.filter(({ aggregate }) => aggregate === "Candidate").map(({ id }) => id))], id => Effect.map(candidates.get(id), state => ({ id, state })));
    for (let running = true; running;) {
      yield* platform.control.drain;
      const next = (yield* all()).find(({ state }) => state.found === "its checks still run");
      running = !!next;
      if (next) yield* deciding.send(new Machine.EndChecks({ branch: "main", change: next.state.change, commit: next.id, found: says(next.state.change, next.state.onto) }));
    }
    const heard = yield* Effect.forEach([...pushed].filter(([, { around }]) => !around), ([change]) => Effect.map(changes.get(change), state => refusal(change, state.heard)));
    return { onMain: list((yield* main.get("main")).at), shipped: (yield* all()).filter(({ state }) => state.timesShipped === 1).map(({ id }) => list(id).at(-1)!), refused: heard.flat(), broken: [] };
  }).pipe(Effect.provide(Machine.Model.layer(layers as never).pipe(Layer.provideMerge(platform.layer)) as never)) as never) as never);
};

/** The host's real code, one line of the scene after the other, once `wrong` has been set up to happen. `then`: what an outsider saw after each line. */
export const onTheHost = async (scene: Scene, wrong?: { readonly on: "queue" | "step"; readonly at: number; readonly how: "before" | "after" | "restart" }, queue = true) => {
  const sim = new Sim(false, queue), changes = changesIn(scene), start = sim.head, commits = new Map<string, string>(), files = new Map<string, string>(), then: string[][] = [];
  const hasQueue = queue;
  let went: string | undefined;
  connect(sim);
  if (wrong?.how === "restart") sim[wrong.on === "queue" ? "dieQueue" : "dieStep"] = wrong.at; else if (wrong) sim[wrong.on === "queue" ? "failQueue" : "failStep"] = { at: wrong.at, how: wrong.how };
  /** Everybody who can be answered now is, and no check ends meanwhile. */
  const still = async () => { for (let before = -1; before !== sim.facts.length;) { before = sim.facts.length; for (let turn = 0; turn < 3; turn++) { await sim.tick(); await sim.hear(); } } if (sim.last) went ??= sim.last; sim.last = ""; };
  const running = (change: string) => sim.running().filter(id => { const { queue, revision } = sim.runs.get(id)!.params; return !!queue === hasQueue && sim.changeOf(revision) === change; });
  for (const [what] of scene.happens) {
    const from = sim.facts.length, change = [...changes.keys()].find(change => what.includes(`pushes ${change}`)) ?? [...changes.keys()].find(change => what.startsWith(`${change} `) || what.endsWith(` ${change}`)) ?? "";
    const { on, sameLine, around, fails, stopped, asks, failsWith } = changes.get(change) ?? { around: false };
    if (what === "the host hears of it") for (let late = sim.undelivered(); late.length; late = sim.undelivered()) await sim.deliver(late[0]!);
    else if (what.includes(" pushes ")) {
      // A change is a file it writes. Who writes to the same line writes the same one, and so does who fixes another's. Two that don't go together say so in both.
      files.set(change, sameLine ? files.get(sameLine)! : on && !failsWith && change === "the fix" ? files.get(on)! : ["a", "b", "c"][files.size]!);
      const clashes = failsWith && on !== failsWith || [...changes].some(([other, { failsWith, on }]) => other !== change && failsWith === change && on !== change);
      const text = fails ? "broken" : stopped ? "stop me" : asks ? "ask" : clashes ? "clash" : `by ${change}`;
      if (around) sim.raw(change, files.get(change)!, text); else commits.set(change, await sim.push(change, files.get(change)!, text, on ? commits.get(on)! : start, start));
    } else if (what.startsWith("somebody stops")) for (const run of running(change)) sim.stop(run);
    // One with a question in it asks first, and then goes on.
    else for (const run of running(change)) for (let turn = 0; turn < (what.endsWith("asks a person") ? 1 : 2) && sim.running().includes(run); turn++) await sim.finish(run);
    await still();
    const heard = new Set<string>();
    for (const { aggregate, id, event } of sim.facts.slice(from)) {
      if (event._tag === "Landed") heard.add(`${list(id).at(-1)} lands`);
      if (event._tag === "LeftMain") heard.add(`main is without ${id} again`);
      if (aggregate === "Change" && event._tag === "Heard") for (const said of refusal(id, String(event.answer))) heard.add(said);
    }
    then.push([...heard]);
  }
  const over = sim.facts.length;
  await sim.settle();
  if (sim.last) went ??= sim.last;
  const { broken } = look(sim.facts, { aroundTheHost: [...changes.values()].some(({ around }) => around), queue }), late = sim.facts.slice(over).filter(({ event }) => ["Landed", "LeftMain", "Heard"].includes(event._tag));
  const answers = sim.pushes.filter(({ kind }) => kind === "queue").map(({ name }) => [name, String(sim.facts.filter(({ id, event }) => id === name && event._tag === "Heard").at(-1)?.event.answer ?? "nothing")] as const);
  const landed = sim.facts.flatMap(({ id, event }) => event._tag === "Landed" && id !== "A on nothing" ? [list(id).at(-1)!] : []), shipped = sim.facts.flatMap(({ id, event }) => event._tag === "Shipped" && id !== "A on nothing" ? [list(id).at(-1)!] : []);
  return { went, then, late: late.map(({ id, event }) => `${id}: ${event._tag}`), onMain: landed, shipped, refused: answers.flatMap(([name, answer]) => refusal(name, answer)),
    broken: [...broken, ...answers.flatMap(([name, answer]) => answer === "it landed" || refusal(name, answer).length ? landed.includes(name) === (answer === "it landed") ? [] : [`${name} hears "${answer}"`] : [`${name} hears ${answer}`])] };
};

/** What is different from how the scene ends, in words. */
export const differs = (scene: Scene, seen: Seen, queue = true): ReadonlyArray<string> => {
  const said: string[] = [], end = endOf(scene), missing = seen.onMain.filter(name => !seen.shipped.includes(name));
  if (seen.onMain.join() !== end.onMain.join()) said.push(`main ends up with ${seen.onMain.join(", ") || "nothing new"}`);
  if (queue && missing.length) said.push(`${missing.join(", ")} landed and never shipped`);
  if (seen.refused.join() !== end.refused.join()) said.push(seen.refused.join(", ") || "nobody is refused");
  return said.length ? said : seen.broken;
};

/** The same scene once for every call to the outside: it fails, only its answer is lost, or the host restarts right after it. */
export const whileThingsGoWrong = async (scene: Scene, queue = true) => {
  const failed = new Map<string, string>(), around = [...changesIn(scene).values()].some(({ around }) => around);
  let tried = 0;
  // Until the scene is over before that call.
  for (const on of around ? ["queue", "step"] as const : ["queue"] as const) for (let at = 1, before = -1; before !== tried; at++) {
    before = tried;
    for (const how of ["before", "after", "restart"] as const) {
      const seen = await onTheHost(scene, { on, at, how }, queue), said = differs(scene, seen, queue).join("; ");
      if (!seen.went) continue;
      tried++;
      if (said && !failed.has(said)) failed.set(said, `${seen.went}${how === "restart" ? " was its last call before a restart" : ""}`);
    }
  }
  return { tried, failed: [...failed].map(([seen, what]) => `${seen}, when the host's ${what}`) };
};
