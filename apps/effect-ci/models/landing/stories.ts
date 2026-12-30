// What the outside may do, one step at a time, and random sequences of it.
import { Sim } from "./world.ts";

export type Step =
  | { readonly do: "empty" }
  | { readonly do: "push"; readonly file: string; readonly text: string; readonly on?: "own" | "stale"; readonly name?: string }
  | { readonly do: "raw"; readonly file: string; readonly text: string; readonly name?: string }
  | { readonly do: "deliver"; readonly pick: number; readonly again?: boolean }
  | { readonly do: "finish"; readonly pick: number }
  | { readonly do: "tick" }
  | { readonly do: "restart queue"; readonly after: number }
  | { readonly do: "restart step"; readonly after: number }
  | { readonly do: "fail queue"; readonly at: number; readonly how: "before" | "after" }
  | { readonly do: "fail step"; readonly at: number; readonly how: "before" | "after" }
  | { readonly do: "stop"; readonly pick: number };

/** Storage over HTTP. world.ts gives each token the life that asked for it, so a dead process can't move a ref. */
export const connect = (sim: Sim) => { globalThis.fetch = (async (_url: string, init: { headers: { authorization: string }; body: Uint8Array }) => sim.fetch(init)) as never; };

export const play = async (steps: ReadonlyArray<Step>, tell?: (line: string) => void, queue = true) => {
  const sim = new Sim(steps[0]?.do === "empty", queue);
  let mine = sim.head, stale = sim.head, n = 0;
  connect(sim);
  for (const step of steps) {
    if (step.do === "empty") tell?.("a new repository, without a main yet");
    else if (step.do === "push") {
      const name = step.name ?? String.fromCharCode(66 + n++), on = step.on === "own" ? mine : step.on === "stale" ? stale : sim.head;
      // A Git client sends where the host said main is; built on their own unlanded commit, it sends both.
      const before = step.on === "own" && sim.chain(mine).includes(sim.head) ? sim.head : step.on === "own" ? stale : on;
      stale = sim.head;
      // Every push changes something.
      const text = sim.files(on)[step.file] === step.text ? `${step.text}+` : step.text;
      mine = await sim.push(name, step.file, text, on, before);
      tell?.(`push ${name} (${step.file}=${step.text}) built on ${sim.name(on)}${on !== before ? `, main seen at ${sim.name(before)}` : ""}`);
    } else if (step.do === "raw") { sim.raw(step.name ?? String.fromCharCode(66 + n++), step.file, sim.files(sim.head)[step.file] === step.text ? `${step.text}+` : step.text); tell?.(`raw git push ${sim.name(sim.head)} (${step.file}=${step.text}) past the host`); }
    else if (step.do === "deliver") {
      const waiting = step.again ? sim.events.map((_, index) => index) : sim.undelivered();
      if (!waiting.length) continue;
      const index = waiting[step.pick % waiting.length]!, event = sim.events[index]!;
      await sim.deliver(index);
      tell?.(`storage's event ${sim.name(event.before)} → ${sim.name(event.after)} arrives${event.delivered > 1 ? " again" : ""}`);
    } else if (step.do === "finish") {
      const runs = sim.running();
      if (!runs.length) continue;
      const id = runs[step.pick % runs.length]!, { params } = sim.runs.get(id)!;
      const said = await sim.finish(id);
      tell?.(`the ${params.queue ? "queue" : "main"} run of ${sim.name(params.revision)} ${said}`);
    } else if (step.do === "tick") { await sim.tick(); tell?.("the queue's alarm"); }
    else if (step.do === "restart queue") { sim.dieQueue = step.after; tell?.(`(the queue's Object will die after ${step.after} more outside calls)`); }
    else if (step.do === "restart step") { sim.dieStep = step.after; tell?.(`(the next Workflow step will die after ${step.after} outside calls)`); }
    else if (step.do === "fail queue") { sim.failQueue = { at: step.at, how: step.how }; tell?.(`(outside call ${step.at} from now of the queue's Object will fail)`); }
    else if (step.do === "fail step") { sim.failStep = { at: step.at, how: step.how }; tell?.(`(outside call ${step.at} of the next Workflow step will fail)`); }
    else {
      const runs = sim.running();
      if (!runs.length) continue;
      const id = runs[step.pick % runs.length]!, { params } = sim.runs.get(id)!;
      sim.stop(id);
      tell?.(`somebody stops the ${params.queue ? "queue" : "main"} run of ${sim.name(params.revision)} in Cloudflare's dashboard`);
    }
    if (sim.last) { tell?.(`  × ${/ failed/.test(sim.last) ? sim.last : `died right after ${sim.last}`}`); sim.last = ""; }
  }
  sim.dieQueue = sim.dieStep = undefined;
  await sim.settle();
  if (sim.last) { tell?.(`  × ${/ failed/.test(sim.last) ? sim.last : `died right after ${sim.last}`}`); sim.last = ""; }
  return { sim };
};

const random = (seed: number) => () => { seed |= 0; seed = seed + 0x6d2b79f5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
export interface Mix { readonly raw: boolean; readonly crashes: boolean; readonly twice: boolean; readonly length: number; readonly fails?: boolean; readonly stops?: boolean }
export const sequence = (seed: number, mix: Mix): Step[] => {
  const next = random(seed), pick = <A>(list: ReadonlyArray<A>) => list[Math.floor(next() * list.length)]!;
  // "ask": its checks stop at a question. Nothing reads the docs.
  const texts = ["1", "2", "3", "broken", "clash", "ask"], files = ["a", "b", "c", "docs"];
  const steps = Array.from({ length: 2 + Math.floor(next() * mix.length) }, (): Step => {
    const kind = next();
    if (kind < 0.3) return { do: "push", file: pick(files), text: pick(texts), ...(next() < 0.35 ? { on: pick(["own", "stale"] as const) } : {}) };
    if (kind < 0.42 && mix.raw) return { do: "raw", file: pick(files), text: pick(texts) };
    if (kind < 0.57 && mix.raw) return { do: "deliver", pick: Math.floor(next() * 4), ...(mix.twice && next() < 0.25 ? { again: true } : {}) };
    if (kind < 0.8) return { do: "finish", pick: Math.floor(next() * 4) };
    if (mix.stops && kind < 0.83) return { do: "stop", pick: Math.floor(next() * 4) };
    if (mix.fails && kind >= 0.88 && (!mix.crashes || next() < 0.5)) { const how = pick(["before", "after"] as const); return next() < 0.7 || !mix.raw ? { do: "fail queue", at: 1 + Math.floor(next() * 40), how } : { do: "fail step", at: 1 + Math.floor(next() * 25), how }; }
    if (kind < 0.88 || !mix.crashes) return { do: "tick" };
    return next() < 0.7 || !mix.raw ? { do: "restart queue", after: 1 + Math.floor(next() * 40) } : { do: "restart step", after: 1 + Math.floor(next() * 25) };
  });
  return seed % 3 ? steps : [{ do: "empty" }, ...steps];
};
