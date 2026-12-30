// Prints what the domain says about one implementation. node models/landing/show.ts model|host|log
// An older host: LANDING_SRC=<its checkout>/apps/effect-ci/src node models/landing/show.ts host
import { scenes as withAQueue, withoutAQueue } from "../../domain/landing/scenes.ts";
import type { Scene } from "./contract.ts";
import { judge } from "./judge.ts";
import { asTheModelDoes, playScene, say, whileThingsGoWrong } from "./play.ts";

const which = process.argv[2] ?? "model", print = (line: string) => process.stdout.write(`${line}\n`);
if (which === "log") {
  const { eventsOf, recorded } = await import("./log.ts"), events = eventsOf(recorded), { broken, happened } = judge(events);
  for (const event of events) print(`    → ${say(event)}`);
  print(broken.length ? broken.map((rule) => `✗ ${rule}`).join("\n") : `✓ ${events.length} events from ${recorded.length} lines keep every rule. ${happened.join(". ")}.`);
  process.exit();
}
const start = which === "model" ? (await import("./model.ts")).model : (await import("./host.ts")).host;
for (const [scenes, queue] of [[withAQueue, true], [withoutAQueue, false]] as const) {
  for (const scene of scenes as ReadonlyArray<Scene>) {
    const wrong = await playScene(scene, start({ queue })), { tried, failed } = which === "model" ? { tried: 0, failed: [] } : await whileThingsGoWrong(scene, start, queue);
    print(`${wrong.length || failed.length ? "✗" : "✓"} ${scene.name}${tried ? `, also after each of ${tried} failures and restarts` : ""}`);
    for (const line of [...wrong, ...failed]) print(`    ${line}`);
  }
  if (which !== "model") print((await asTheModelDoes(start, { runs: 1000, queue }))?.map((line) => `    ${line}`).join("\n") ?? `✓ 1,000 random orders ${queue ? "with" : "without"} a queue go as in the model`);
}
