// Prints what the domain says about one implementation. node models/landing-typed/show.ts model|host|log
import { scenes } from "../../domain/landing-typed/scenes.ts";
import type { Start } from "./contract.ts";
import { inAnyOrder, playScene, playSceneWithRestarts } from "./play.ts";

const [which = "model", runs = "1000", seed = "1"] = process.argv.slice(2), say = (line: string) => process.stdout.write(`${line}\n`);
if (which === "log") {
  const { eventsOf, recorded } = await import("./log.ts"), { judge, say: tell } = await import("./play.ts");
  const events = eventsOf(recorded), { broken, happened } = judge(events);
  for (const event of events) say(`    → ${tell(event)}`);
  say(broken.length ? broken.map((rule) => `✗ ${rule}`).join("\n") : `✓ ${events.length} events from ${recorded.length} lines keep every rule. ${happened.join(". ")}.`);
  // Would it notice? The same log without its last line about a deploy.
  const without = recorded.filter((line) => !/ b .*on main: /.test(line));
  say(`The same log with ${recorded.length - without.length} line taken out:\n${judge(eventsOf(without)).broken.map((rule) => `✗ ${rule}`).join("\n")}`);
  process.exit();
}
const start: Start = which === "model" ? (await import("./model.ts")).model : (await import("./host.ts")).host;

for (const scene of scenes) {
  const wrong = await playScene(scene, start());
  say(`${wrong.length ? "✗" : "✓"} ${scene.name}`);
  for (const line of wrong) say(`    ${line}`);
  if (which === "model") continue;
  const { restarts, wrong: found } = await playSceneWithRestarts(scene, start);
  say(`${found.length ? "✗" : "✓"}   … again ${restarts} times, each with a restart after another call: ${found.length ? `${found.length} go wrong` : "the same"}`);
  for (const { after, wrong } of found) say(`    ${after}: ${wrong.join("; ")}`);
}
const { runs: ran, neverHappened, shortest } = await inAnyOrder(start, { runs: Number(runs), seed: Number(seed), restarts: which !== "model" });
say(`${shortest || neverHappened.length ? "✗" : "✓"} ${ran} random orders${which === "model" ? "" : ", with restarts"}${shortest ? ": the shortest that breaks a rule" : ""}`);
for (const name of neverHappened) say(`    never happened: ${name}`);
if (shortest) for (const line of [...shortest.lines, ...shortest.broken.map((rule) => `✗ ${rule}`)]) say(`    ${line}`);
