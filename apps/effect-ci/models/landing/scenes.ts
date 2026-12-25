// Plays a scene of ../../domain/landing/scenes.ts: on the model, on the host's real code, and on that code while something goes wrong.
import * as InMemory from "@alchemy.run/domain/InMemory";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { scenes } from "../../domain/landing/scenes.ts";
import { look } from "./judge.ts";
import * as Machine from "./machine.ts";
import { play, type Step } from "./stories.ts";

export type Scene = (typeof scenes)[string];
type Seen = { onMain: ReadonlyArray<string>; shipped: ReadonlyArray<string>; heard: Record<string, string>; broken: ReadonlyArray<string> };
/** `Bob on Ada on A`, as the list Ada, Bob. */
const list = (head: string) => head.split(" on ").filter(name => name !== "nothing" && name !== "A").reverse();

/** The model, with somebody outside who runs the checks. It knows no way around the host: there, everybody stands in line. */
export const onTheModel = ({ pushed }: Scene): Promise<Seen> => {
  const platform = InMemory.make({ manual: true }), layers = Layer.mergeAll(Machine.SomebodysTurnLive, Machine.CheckTheNextLive, Machine.ShipWhatLandedLive);
  const says = (change: string, onto: string) => {
    const [what, other] = pushed[change]!.split(" with "), there = other !== undefined && list(onto).includes(other);
    return what === "fails" || what === "is stopped" || what === "breaks" && there ? "it did not pass" : what === "conflicts" && there ? "it conflicts with main" : "it passed";
  };
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const pushing = yield* Machine.Pushing, deciding = yield* Machine.Deciding, changes = yield* Machine.Change, candidates = yield* Machine.Candidate, main = yield* Machine.Main;
    for (const change of Object.keys(pushed)) yield* pushing.send(new Machine.PushIt({ branch: "main", change }));
    const all = () => Effect.forEach([...new Set(platform.control.commits.filter(({ aggregate }) => aggregate === "Candidate").map(({ id }) => id))], id => Effect.map(candidates.get(id), state => ({ id, state })));
    for (let running = true; running;) {
      yield* platform.control.drain;
      const next = (yield* all()).find(({ state }) => state.found === "its checks still run");
      running = !!next;
      if (next) yield* deciding.send(new Machine.EndChecks({ branch: "main", change: next.state.change, commit: next.id, found: says(next.state.change, next.state.onto) }));
    }
    const heard = yield* Effect.forEach(Object.keys(pushed), change => Effect.map(changes.get(change), state => [change, state.heard] as const));
    return { onMain: list((yield* main.get("main")).at), shipped: (yield* all()).filter(({ state }) => state.timesShipped === 1).map(({ id }) => list(id).at(-1)!), heard: Object.fromEntries(heard), broken: [] };
  }).pipe(Effect.provide(Machine.Model.layer(layers as never).pipe(Layer.provideMerge(platform.layer)) as never)) as never) as never);
};

/** A change is a file it writes: who conflicts writes the same one, who breaks with another needs both. */
const pushes = ({ pushed, aroundTheHost = [] }: Scene): Step[] => {
  const file: Record<string, string> = {}, breaks = Object.values(pushed).flatMap(what => what.startsWith("breaks with ") ? [what.slice(12)] : []);
  return Object.entries(pushed).flatMap(([name, what], nth): Step[] => {
    file[name] = what.startsWith("conflicts with ") ? file[what.slice(15)]! : ["a", "b", "c"][nth]!;
    const text = what === "fails" ? "broken" : what === "is stopped" ? "stop me" : what === "passes after a yes" ? "ask" : what.startsWith("breaks") || breaks.includes(name) ? "clash" : `by ${name}`;
    // Storage tells the host about a push around it a moment later.
    return aroundTheHost.includes(name) ? [{ do: "raw", name, file: file[name]!, text }] : [...aroundTheHost.length ? [{ do: "deliver", pick: 0 } as const] : [], { do: "push", name, file: file[name]!, text, on: "stale" }];
  });
};
/** The host's real code, once `wrong` has been set up to happen. */
export const onTheHost = async (scene: Scene, wrong: ReadonlyArray<Step> = [], told?: (line: string) => void): Promise<Seen> => {
  const { sim } = await play([...wrong, ...pushes(scene)], told), { broken } = look(sim.facts, !!scene.aroundTheHost);
  return { onMain: list(sim.idOf(sim.head)), shipped: sim.facts.filter(({ id, event }) => event._tag === "Shipped" && id !== "A on nothing").map(({ id }) => list(id).at(-1)!), broken,
    heard: Object.fromEntries(sim.pushes.map(({ name }) => [name, String(sim.facts.filter(({ id, event }) => id === name && event._tag === "Heard").at(-1)?.event.answer ?? "nothing yet")])) };
};

/** What is different from how the scene ends, in words. */
export const differs = (scene: Scene, seen: Seen): ReadonlyArray<string> => {
  const said: string[] = [];
  if (seen.onMain.join() !== scene.onMain.join()) said.push(`main ends up with ${seen.onMain.join(", ") || "nothing new"}`);
  const missing = seen.onMain.filter(name => !seen.shipped.includes(name));
  if (missing.length) said.push(`${missing.join(", ")} landed and never shipped`);
  for (const [name, answer] of Object.entries(scene.heard)) if (seen.heard[name] !== answer) said.push(`${name} hears "${seen.heard[name]}"`);
  return said.length ? said : seen.broken;
};

/** The same scene once for every call to the outside: it fails, only its answer is lost, or the host restarts right after it. */
export const whileThingsGoWrong = async (scene: Scene) => {
  const failed = new Map<string, string>();
  let tried = 0;
  const whose = scene.aroundTheHost ? ["queue", "step"] as const : ["queue"] as const;
  for (const who of whose) for (let at = 1; at <= 150; at++) for (const step of [{ do: `fail ${who}`, at, how: "before" }, { do: `fail ${who}`, at, how: "after" }, { do: `restart ${who}`, after: at }] as Step[]) {
    const told: string[] = [], seen = differs(scene, await onTheHost(scene, [step], line => told.push(line))).join("; "), what = told.find(line => line.includes("×"))?.trim().slice(2);
    if (!what) continue; // The scene was over before that call.
    tried++;
    if (seen && !failed.has(seen)) failed.set(seen, what);
  }
  return { tried, failed: [...failed].map(([seen, what]) => `${seen}, when the host's ${what}`) };
};
