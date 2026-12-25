// Plays the scenes of ../../domain/shipping/scenes.ts on the host's real code, and says in the same words what came of it.
import { mock } from "node:test";
import { type goingBack, whatRunsAgain, whenAdaIsStillDeploying, whenBobIsFirst, whoDeploys } from "../../domain/shipping/scenes.ts";
import { forcedRun, queueRef, remoteRunAllowed } from "../../src/artifacts-push.ts";
import { ingestEvent, signature } from "../../src/event-ingest.ts";
import { startScheduledRun } from "../../src/repository-schedule.ts";
import { world } from "./world.ts";

type World = ReturnType<typeof world>;
/** What the platform says of a run that somebody stopped, and when it can't tell. */
const stopped = ["terminated", "throws (instance.not_found) Instance does not exist"];
const cannotTell = ["throws Network connection lost.", "throws Durable Object reset because its code was updated.", "unknown"];
const byHand = async (w: World, by: string) => {
  const forced = await forcedRun(new Request("https://host.example/runs", { method: "POST", body: JSON.stringify({ ref: w.ref, revision: w.idOf(by) }) }));
  return w.start(crypto.randomUUID(), await forced.json() as object);
};
const both = async () => {
  const w = world();
  w.commit("Ada", "v1"); w.commit("Bob", "v2");
  await w.lands("Ada");
  return w;
};

const aboutAda: Record<keyof typeof whenAdaIsStillDeploying, ReadonlyArray<string | undefined>> = {
  "her run goes on": [undefined],
  "nobody can tell whether her run goes on": cannotTell,
  "nobody can tell at first, and then her run turns out to be stopped": cannotTell,
  "somebody stopped her run": stopped,
  "somebody stopped her run, but her deploy may still be at work": stopped,
  "the answer of her deploy got lost": [undefined],
  "her run goes on, and somebody stops his while it waits": [undefined],
  "her run goes on, and Cid's commit lands too": [undefined],
};
export const adaIsStillDeploying = async (what: keyof typeof whenAdaIsStillDeploying, log: string[] = []) => {
  const seen = new Set<string>();
  for (const says of aboutAda[what]) {
    const w = await both(), { happened, outside } = w;
    outside.held.add("Ada deploy");
    void w.mainRuns("Ada");
    await w.still();
    await w.lands("Bob");
    if (says) outside.says.set(w.runOf("Ada"), says);
    if (what.includes("may still be at work")) outside.unstoppable.add("Ada deploy");
    if (what.includes("got lost")) w.end("Ada deploy", "loses its answer");
    if (what.includes("at first")) mock.timers.enable({ apis: ["setTimeout"] });
    void w.mainRuns("Bob");
    await w.still();
    if (what.includes("at first")) {
      outside.says.set(w.runOf("Ada"), "terminated");
      mock.timers.tick(5_000);
      await w.still();
      mock.timers.reset();
    }
    if (what.includes("stops his")) outside.says.set(w.runOf("Bob"), "terminated");
    if (what.includes("Cid's")) {
      outside.held.add("Bob deploy");
      w.commit("Cid", "v3");
      await w.lands("Cid");
      void w.mainRuns("Cid");
      await w.still();
    }
    const waited = !happened.includes("Bob deploy starts");
    for (const by of ["Ada", "Bob"]) { w.end(`${by} deploy`); await w.still(); }
    log.push(...await w.log());
    const deploys = happened.filter(line => line.includes(" deploy ")).join(", ");
    seen.add(deploys === "Ada deploy starts, Ada deploy passes" && w.live.join() === "v1" ? "his never starts"
      : deploys === ["Ada", "Bob", "Cid"].map(by => `${by} deploy starts, ${by} deploy passes`).join(", ") ? "his waits until hers has ended, and Cid's until his has"
      : w.live.at(-1) !== "v2" ? `${w.live.at(-1)} is live`
      : waited && deploys === "Ada deploy starts, Ada deploy passes, Bob deploy starts, Bob deploy passes" ? "his waits until hers has ended"
      : !waited && deploys === "Ada deploy starts, Ada deploy is stopped, Bob deploy starts, Bob deploy passes" ? "hers is stopped, then his starts" : deploys);
  }
  return [...seen].join("; or: ");
};

export const bobIsFirst = async (what: keyof typeof whenBobIsFirst) => {
  const w = await both(), atWork = what.includes("is at work");
  await w.lands("Bob");
  if (atWork) w.outside.held.add("Bob deploy");
  const bob = w.mainRuns("Bob");
  await (atWork ? w.still() : bob);
  const ada = what.includes("by hand") ? byHand(w, "Ada") : w.mainRuns("Ada");
  await w.still();
  if (atWork) w.end("Bob deploy", what.includes("fails") ? "fails" : "passes");
  // A deploy that fails is no replaced one, whatever code it ends with.
  if ((await bob)!.status !== (what.includes("fails") ? "failed" : "passed")) return `his run ${(await bob)!.status}`;
  const { status, replacedBy } = (await ada)!, hers = w.happened.filter(line => /Ada (deploy|announce) starts/.test(line)).length;
  return status === "replaced" && replacedBy!.commit === w.idOf("Bob") && !hers && w.live.join() === "v2" ? "his replaces hers: it never starts, and nothing after it runs"
    : status === "passed" && hers === 2 && w.live.length === 2 && w.live.at(-1) === "v1" ? "hers starts after his" : `${status}: ${w.happened.join(", ")}`;
};

/** What is live in the end. */
export const goesBack = async (bobs: (typeof goingBack)[number]) => {
  const w = await both(), waits = bobs === "its deploy is still at work";
  const ends = bobs.includes("failed") ? "fails" : bobs.includes("lost") ? "loses its answer" : undefined;
  w.commit("Cid", "v1");
  await w.mainRuns("Ada");
  await w.lands("Bob");
  if (bobs.includes("another version")) w.outside.version = "1.2.4";
  if (bobs.includes("another name")) w.outside.deploy = "ship";
  if (waits || ends) w.outside.held.add("Bob deploy");
  if (!/after Cid's|never/.test(bobs)) void w.mainRuns("Bob");
  await w.still();
  if (ends) w.end("Bob deploy", ends);
  await w.still();
  Object.assign(w.outside, { version: "1.2.3", deploy: "deploy" });
  await w.lands("Cid");
  const cid = w.mainRuns("Cid");
  await w.still();
  if (waits) w.end("Bob deploy");
  await cid;
  if (bobs === "it comes after Cid's") await w.mainRuns("Bob");
  return w.live.at(-1);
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
