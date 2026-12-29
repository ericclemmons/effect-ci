// node models/landing-typed/graph/show.ts graphs|host
import { host } from "../host.ts";
import { playRestart, playTests, testsFrom, walkMachine, walkModel, walkOne } from "./walk.ts";

const say = (line: string) => process.stdout.write(`${line}\n`), names = ["login", "search", "prices"];
if (process.argv[2] === "graphs") {
  say("States reached                 machine   Alchemy model");
  for (const n of [1, 2, 3]) say(`${n} change${n > 1 ? "s" : " "}${" ".repeat(20)}${String(walkMachine(names.slice(0, n)).length).padStart(8)}${String(walkModel(names.slice(0, n)).length).padStart(16)}`);
  const paths = walkMachine(names.slice(0, 2));
  say(`\nPaths for two changes with a restart in them: ${paths.filter(({ moves }) => moves.some(({ type }) => type === "restart")).length} of ${paths.length}`);
  for (const after of ["main moved", "forgotten"] as const) {
    say(`\nOne change, a restart leads to "${after}"`);
    for (const { state, moves, deadEnd } of walkOne(after)) say(`  ${moves.join(" → ") || "(start)"}  ⇒  ${state}${deadEnd ? "   (no way out)" : ""}`);
  }
} else {
  const tests = testsFrom(names.slice(0, 2));
  for (const [title, trouble] of [["as they are", undefined], ["restart after a call", "restart"], ["a call fails", "fails"], ["a call works, its answer is lost", "answer lost"]] as const) {
    const { played, wrong } = await playTests(tests, host, trouble);
    say(`${wrong.length ? "✗" : "✓"} ${tests.length} paths, ${title}: ${played} runs, ${wrong.length} end differently`);
    for (const line of [...new Set(wrong)].slice(0, 2)) say(`    ${line}`);
  }
  for (const after of ["main moved", "forgotten"] as const) {
    const { agrees, broken } = await playRestart(after, host);
    say(`${agrees ? "✓" : "✗"} push → pass → restart, where the machine leads to "${after}"${broken.length ? `. The rule without a machine: ✗ ${broken.join(", ")}` : ""}`);
  }
}
