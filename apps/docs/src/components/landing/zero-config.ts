// Zero Config: one small project set up three ways, without a ci.ts, and the same two commands in each. Real output on a
// laptop, effect-ci 0.1.354 (src/data/zero-config), each line with the second it came at: the lines below are found in it, and the
// build stops when one isn't there (any more). The tools' own lines are left out.
import packageRun from "../../data/zero-config/package-run.txt?raw"
import packageDeploy from "../../data/zero-config/package-deploy.txt?raw"
import viteRun from "../../data/zero-config/vite-plus-run.txt?raw"
import viteDeploy from "../../data/zero-config/vite-plus-deploy.txt?raw"
import turboRun from "../../data/zero-config/turbo-run.txt?raw"
import turboDeploy from "../../data/zero-config/turbo-deploy.txt?raw"
import turboPlan from "../../data/zero-config/turbo-plan.txt?raw"
import { spent, type Line } from "./lines"
import reused from "../../data/zero-config/reused.json"
const second = 5600, plays = 4000
/** A run's lines with the second each came at. */
const read = (text: string) => text.split("\n").filter(Boolean).map(line => { const [t, ...rest] = line.split("\t"); return { t: Number(t), text: rest.join("\t") } })
/** The steps' own lines of a run, in the order they were printed; the replay keeps their pace. */
const steps = (text: string, wanted: RegExp) => read(text).filter(line => wanted.test(line.text) && !/checkout|passed in/.test(line.text))
const pace = (text: string, from: number, ms: number) => { const all = steps(text, /^[▸✓⚡] \S/), first = all[0]!.t, last = all.at(-1)!.t
  return (t: number) => Math.round(from + 500 + (t - first) / (last - first) * ms) }
const typed = (command: string, text: string, wanted: RegExp, from: number, ms: number): Line[] => { const at = pace(text, from, ms)
  return [{ text: `$ ${command}`, at: from }, ...steps(text, wanted).map(line => ({ text: line.text.replace(/  [\d.]+s$/, ""), t: line.t, at: at(line.t) }))] }
const recorded = { package: [packageRun, packageDeploy], "vite-plus": [viteRun, viteDeploy], turbo: [turboRun, turboDeploy] } as const
type View = keyof typeof recorded
const terminal = (view: View) => {
  const [run, deploy] = recorded[view], wanted = view === "turbo" ? /^[⚡✓] \S/ : /^[▸✓⚡] /
  if (!/⚡ .*build.*reused/.test(deploy)) throw new Error("src/data/zero-config: a deploy doesn't say that `build` is reused")
  return [...typed("ci run lint test build", run, wanted, 0, plays), { text: "", at: second - 100 }, ...typed("ci run deploy", deploy, wanted, second, 1500)]
}
export const terminals = (Object.keys(recorded) as View[]).map(view => ({ view, lines: terminal(view) }))
/** When a step started and ended, how long it took and, in the second command, when it was reused. */
const times = (view: View, id: string) => {
  const [run, deploy] = recorded[view], name = id.replace(/[/#]/g, "\\$&"), of = (text: string, said: string) => read(text).find(line => new RegExp(`^${said} ${name}( |$)`).test(line.text))
  const ran = of(run, "✓"), text = ran ? run : deploy, begun = of(text, "▸"), took = Number(/([\d.]+)s$/.exec((ran ?? of(deploy, "✓"))?.text ?? "")?.[1])
  if (!begun || !took) throw new Error(`src/data/zero-config: ${view} has no "✓ ${id}" with its time`)
  const at = ran ? pace(run, 0, plays) : pace(deploy, second, 1500), again = ran && of(deploy, "⚡"), reusedIn = (reused.seconds[view] as Record<string, number>)[id]
  return { from: at(begun.t), at: at(Math.min(begun.t + took, (ran ?? of(deploy, "✓"))!.t)), time: spent(took), again: again && pace(deploy, second, 1500)(again.t), againTime: again && reusedIn ? spent(reusedIn) : undefined }
}
const timed = <N extends { id: string }>(view: View, nodes: N[]) => nodes.map(node => ({ ...node, ...times(view, node.id) }))
export const small = (view: View) => {
  const edges = [["install", "lint"], ["install", "test"], ["install", "build"], ["build", "deploy"]] as [string, string][]
  return { edges, nodes: timed(view, ([["install", 0, 1], ["lint", 1, 0], ["test", 1, 1], ["build", 1, 2], ["deploy", 2, 2]] as const).map(([id, col, row]) => ({ id, label: id, col, row }))) }
}
const planned = [...turboPlan.matchAll(/^○ (\S+)(?: depends on (.+))?$/gm)].map(([, id, needs]) => ({ id: id!, needs: needs?.split(", ") ?? [] })).filter(({ id }) => id !== "checkout")
const spots: Record<string, [col: number, row: number]> = { install: [0, 1], "core#lint": [1, 0], "core#build": [1, 1], "web#lint": [1, 2], "admin#lint": [1, 3], "core#test": [2, 0], "web#build": [2, 1], "admin#build": [2, 2], "web#test": [3, 0], "web#deploy": [3, 1], "admin#deploy": [3, 2] }
/** A Turborepo's plan is its own graph. */
const turboEdges = planned.flatMap(({ id, needs }) => needs.filter(need => need !== "checkout").map(need => [need, id] as [string, string]))
export const turbo = {
  nodes: timed("turbo", planned.map(({ id }) => { const label = id.replace("@turbo-ci/", ""), [col, row] = spots[label]!; return { id, label, col, row } })),
  edges: turboEdges,
}
/** What `ci plan` says a push does with it. */
export const onPush = /^On a push, .+$/m.exec(turboPlan)?.[0] ?? (() => { throw new Error("src/data/zero-config/turbo-plan.txt doesn't say what a push does") })()
