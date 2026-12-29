// Plays the scenes of ../../domain/shipping/scenes.ts on the host's real code, and says in the same words what came of it.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { type Scene, whatRunsAgain, whoDeploys } from "../../domain/shipping/scenes.ts";
import { forcedRun, queueRef, remoteRunAllowed } from "../../src/artifacts-push.ts";
import { ingestEvent, signature } from "../../src/event-ingest.ts";
import { startScheduledRun } from "../../src/repository-schedule.ts";
import { world } from "./world.ts";

type World = ReturnType<typeof world>;
/** How a commit's run ended, and which commit replaced it. */
type Ended = { ended?: string; by?: string | undefined };
/** What the platform says of a run that somebody stopped, and when it can't tell. */
const stopped = ["terminated", "throws (instance.not_found) Instance does not exist"];
const cannotTell = ["throws Network connection lost.", "throws Durable Object reset because its code was updated.", "unknown"];
const byHand = async (w: World, by: string) => {
  const forced = await forcedRun(new Request("https://host.example/runs", { method: "POST", body: JSON.stringify({ ref: w.ref, revision: w.idOf(by) }) }));
  return w.start(crypto.randomUUID(), await forced.json() as object);
};

const linesWhen = async ({ happens }: Scene, says: string, log: string[]) => {
  const w = world(), { outside, happened, live } = w, told: string[][] = [], begun = new Map<string, Ended>(), said = new Set<string>();
  const renamed = happens.some(([what]) => what.includes("something else")), late = happens.some(([what]) => what.startsWith("it turns out"));
  w.commit("Ada", "v1"); w.commit("Bob", "v2"); w.commit("Cid", happens.some(([what]) => what.startsWith("Cid goes back")) ? "v1" : "v3");
  for (const [what] of happens) {
    const who = /Ada|Bob|Cid/.exec(what)![0], step = `${who} ${who === "Bob" && renamed ? "ship" : "deploy"}`, from = happened.length, was = live.length, now: string[] = [], ends: string[] = [];
    const begins = (run: Promise<{ readonly status: string; readonly replacedBy?: { readonly commit: string } } | undefined>) => { const it: Ended = {}; begun.set(who, it); outside.held.add(step); void run.then(end => { it.ended = end?.status ?? "not started"; it.by = end?.replacedBy?.commit; }); };
    if (what.includes("another version")) outside.version = "1.2.4";
    if (what.includes("something else")) outside.deploy = "ship";
    if (what.includes(" lands")) { await w.lands(who); if (!what.includes("slow")) begins(w.mainRuns(who)); }
    else if (what.endsWith("gets to its deploy")) begins(w.mainRuns(who));
    else if (what.endsWith("by hand")) begins(byHand(w, who));
    else if (what.startsWith("somebody stops") || what.startsWith("nobody can tell")) {
      outside.says.set(w.runOf(who), says);
      if (what.includes("may still be at work")) outside.unstoppable.add(step);
      // So that the time until the host asks again goes by at once.
      if (late) mock.timers.enable({ apis: ["setTimeout"] });
    } else if (what.startsWith("it turns out")) { outside.says.set(w.runOf(who), "terminated"); mock.timers.tick(5_000); await w.still(); mock.timers.reset(); }
    else w.end(step, what.endsWith("passes") ? "passes" : what.endsWith("half way") ? "fails" : "loses its answer");
    await w.still();
    // The next commit has a new host again, or the old name.
    Object.assign(outside, { version: "1.2.3", deploy: "deploy" });
    const did = (does: string) => happened.slice(from).flatMap(line => { const by = new RegExp(`^(\\w+) (?:deploy|ship) ${does}$`).exec(line)?.[1]; return by ? [`${by}'s deploy ${does}`] : []; });
    now.push(...did("is stopped"), ...live.slice(was).map(version => `${version} is live`), ...did("starts"));
    for (const [by, { ended, by: replacer }] of begun) {
      const shows = ended === "failed" ? "failed" : ended === "replaced" ? `replaced by ${["Ada", "Bob", "Cid"].find(other => w.idOf(other) === replacer)}'s` : undefined;
      const seen = `${by}'s commit shows as ${shows}`;
      // How a run shows that somebody stopped is not this area's.
      if (shows && !outside.says.has(w.runOf(by)) && !said.has(seen)) { ends.push(seen); said.add(seen); }
      if (happened.some(line => line === `${by} deploy starts` || line === `${by} ship starts`)) continue;
      const how = !ended ? "waits" : ended === "passed" || ended === "not started" ? "isn't needed" : "never starts", line = `${by}'s deploy ${how}`;
      if (how === "never starts" && happened.includes(`${by} announce starts`)) now.push(`${by} announces it all the same`);
      if (!said.has(line)) now.push(line);
      said.add(line);
    }
    told.push([what, ...now, ...ends]);
  }
  log.push(...await w.log());
  return told;
};
/** What an outsider sees after each line. When the platform can say a thing in several ways, each of them has to come out the same. */
export const played = async (scene: Scene, log: string[] = []) => {
  const lines = scene.happens.map(([what]) => what), ways = lines.some(what => what.startsWith("nobody can tell")) ? cannotTell : stopped, all = new Map<string, string[][]>();
  for (const says of ways) { const told = await linesWhen(scene, says, log); all.set(JSON.stringify(told), told); }
  assert.equal(all.size, 1, `it depends on how the platform says it: ${[...all.keys()].join("\n")}`);
  return [...all.values()][0]!;
};

export const runsAgain = async (what: keyof typeof whatRunsAgain): Promise<ReadonlyArray<string>> => {
  const w = world(), { outside } = w;
  const run = async (by: string, app: string, readme?: string) => { w.commit(by, app, readme); await w.lands(by); return w.mainRuns(by); };
  if (what.includes("since the last deploy started")) outside.secretChangedTo = "two";
  if (what.includes("last deploy failed")) outside.held.add("Ada deploy");
  if (what.includes("at work at once")) outside.held.add("Ada check").add("Bob check");
  const first = run("Ada", "v1");
  await w.still();
  if (what.includes("last deploy failed")) w.end("Ada deploy", "fails");
  if (what.includes("at work at once")) {
    void run("Bob", "v2");
    for (const by of ["Ada", "Bob"]) { await w.still(); w.end(`${by} check`); }
    await w.still();
  }
  await first;
  if (what.includes("again by hand")) await byHand(w, "Ada");
  if (what.includes("an older commit")) { await run("Bob", "v2"); await byHand(w, "Ada"); }
  if (what.includes("secret")) { outside.secret = "two"; outside.secretChangedTo = undefined; }
  if (what.includes("account")) outside.account = "f".repeat(32);
  w.happened.length = 0;
  await (what === "nothing, but somebody starts it by hand" ? byHand(w, "Ada")
    : run("Cid", what.includes("every step reads") ? "v3" : /at once|older/.test(what) ? "v2" : "v1", what.includes("no step reads") ? "2" : ""));
  return w.happened.flatMap(line => line.match(/^\w+ (\w+) starts$/)?.[1] ?? []);
};

export const deploys = async (who: keyof typeof whoDeploys) => {
  const w = world(who.includes("trunk") ? "trunk" : "main"), revision = w.commit("Ada", "v1"), landed = who.includes("that landed");
  w.outside.head = revision;
  if (landed) await w.lands("Ada");
  const feature = "refs/heads/feature", created: object[] = [];
  const workflow = { create: async ({ params }: { params: object }) => { created.push(params); } } as never, { index } = w;
  const environment = { ...w.environment(), EFFECT_CI_EVENTS_SECRET: "secret" }, hasLanded = async (...commit: [string, string, string]) => index.landed(...commit);
  // What each of them asks the host to run. `refused`: the host says no. It would still have to deploy nothing if it ran.
  let ran: object = { ref: w.ref, revision }, refused = false;
  if (who.includes("waits to land")) ran = { ref: queueRef("main", revision), revision, queue: { base: "main" } };
  else if (who.startsWith("a commit on another branch")) ran = { ref: feature, revision };
  else if (who.includes("by hand")) {
    const asked = { repository: w.repository, ref: who.includes("another branch") ? feature : w.ref, revision };
    refused = !await remoteRunAllowed(environment, index, asked);
    ran = asked;
  } else if (who.startsWith("the schedule")) {
    refused = "skipped" in await startScheduledRun(environment, workflow, { repo: w.repo, cron: "0 3 * * *" }, 0, hasLanded);
    ran = created[0] ?? { ...ran, schedule: { cron: "0 3 * * *", scheduledTime: 0 } };
  } else if (who.startsWith("an alert")) {
    const body = JSON.stringify({ type: "flag_changed", flag: "x", enabled: true });
    const headers = { "x-effect-ci-signature": await signature("secret", body) };
    const request = new Request(`https://host.example/events/${w.repo}`, { method: "POST", body, headers });
    refused = (await ingestEvent(request, environment, workflow, hasLanded, async () => ({ on: { default: ["FlagChanged"] } }))).status === "ignored";
    ran = created[0] ?? { revision, event: { type: "flag_changed", payload: {} } };
  }
  await w.start("a-run", ran);
  const shipped = w.live.length > 0;
  if (refused) return shipped ? "is refused, and would deploy" : "doesn't run";
  return shipped ? "deploys" : w.happened.includes("Ada check starts") ? "runs, and deploys nothing" : "nothing runs";
};
