// The host's real code. It knows nothing of the domain: this file does to it what a command says, and says in the domain's events what came of it.
// world.ts plays what it talks to.
import { mock } from "node:test";
import type { Next, Run } from "../../domain/shipping/scenes.ts";
import { Announced, DeployIsntNeeded, DeployIsStopped, DeployNeverStarts, DeployStarts, DeployWaits, HalfIsLive, IsLive, Landed, LostTrack, ReachedItsDeploy, RunStopped, ShowsAsFailed, ShowsAsReplaced } from "../../domain/shipping/shipping.ts";
import { forcedRun, queueRef, remoteRunAllowed } from "../../src/artifacts-push.ts";
import { ingestEvent, signature } from "../../src/event-ingest.ts";
import { startScheduledRun } from "../../src/repository-schedule.ts";
import type { Event, Implementation, Scene } from "./model.ts";
import { world, type Fact } from "./world.ts";

type World = ReturnType<typeof world>;
/** How the platform says of a run that somebody stopped it, and that it can't tell. */
interface Says { readonly stopped: string; readonly cannotTell: string }
/** It has several ways, and each of them has to come out the same. */
const platformSays: ReadonlyArray<Says> = [
  { stopped: "terminated", cannotTell: "throws Network connection lost." },
  { stopped: "throws (instance.not_found) Instance does not exist", cannotTell: "throws Durable Object reset because its code was updated." },
  { stopped: "terminated", cannotTell: "unknown" },
];
export const waysToSay = ({ steps }: Scene): ReadonlyArray<Says> => {
  const has = (tag: string) => steps.some((step) => step._tag === "When" && step.command._tag === tag);
  return platformSays.slice(0, has("LoseTrack") ? 3 : has("StopRun") ? 2 : 1);
};
const byHand = async (w: World, by: string, run = crypto.randomUUID() as string) => {
  const forced = await forcedRun(new Request("https://host.example/runs", { method: "POST", body: JSON.stringify({ ref: w.ref, revision: w.idOf(by) }) }));
  return w.start(run, await forced.json() as object);
};

export const host = (says: Says = platformSays[0]!): Implementation & { readonly log: () => Promise<string> } => {
  const w = world(), { outside, happened } = w, steps = new Map<string, string>();
  // The time until the host asks again never goes by on its own, and nothing is left waiting for it after a scene.
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout"] });
  /** A run that got to its deploy: how it ended, which commit replaced it, and what it was seen doing already. */
  interface Begun { readonly run: string; ended?: string; by?: string | undefined; started?: true; waited?: true; over?: true; shown?: true; stopped?: true }
  const begun = new Map<string, Begun>();
  const begins = (commit: string, id: string, run: Promise<{ readonly status: string; readonly replacedBy?: { readonly commit: string } } | undefined>) => {
    const it: Begun = { run: id };
    begun.set(commit, it);
    outside.held.add(steps.get(commit)!);
    void run.then((end) => { it.ended = end?.status ?? "not started"; it.by = end?.replacedBy?.commit; });
  };
  const seen = (fact: Fact): ReadonlyArray<Event> => {
    const { by: commit } = fact, it = begun.get(commit);
    if (!fact.deploys) return fact.step === "announce" && fact.did === "starts" ? [new Announced({ commit })] : [];
    if (fact.did === "ships") return [new (fact.half ? HalfIsLive : IsLive)({ version: fact.version, from: commit })];
    if (fact.did === "starts" && it) it.started = true;
    return [new (fact.did === "starts" ? DeployStarts : DeployIsStopped)({ commit })];
  };
  /** What a commit's run shows, beside what its deploy did. */
  const shows = (commit: string, it: Begun): { readonly deploy: ReadonlyArray<Event>; readonly run: ReadonlyArray<Event> } => {
    const deploy: Event[] = [], run: Event[] = [];
    if (!it.started && !it.over) {
      if (it.ended) { it.over = true; deploy.push(new (it.ended === "passed" || it.ended === "not started" ? DeployIsntNeeded : DeployNeverStarts)({ commit })); }
      else if (!it.waited) { it.waited = true; deploy.push(new DeployWaits({ commit })); }
    }
    // How a run shows that somebody stopped is not this area's.
    if ((it.ended === "failed" || it.ended === "replaced") && !it.shown && !it.stopped) {
      it.shown = true;
      run.push(it.ended === "failed" ? new ShowsAsFailed({ commit }) : new ShowsAsReplaced({ commit, by: [...steps.keys()].find((other) => w.idOf(other) === it.by) ?? "nobody" }));
    }
    return { deploy, run };
  };

  return {
    send: async (command) => {
      const { commit } = command, from = happened.length, first: Event[] = [];
      switch (command._tag) {
        case "Land": {
          const { version, itsRun, onAnother } = command;
          w.commit(commit, version);
          if (onAnother === "version of Effect CI") outside.version = "1.2.4";
          if (onAnother === "name for its deploy step") outside.deploy = "ship";
          steps.set(commit, `${commit} ${outside.deploy}`);
          await w.lands(commit);
          first.push(new Landed({ commit, version, anotherWay: onAnother !== undefined }));
          if (itsRun === "is slow") break;
          first.push(new ReachedItsDeploy({ commit, byHand: false }));
          begins(commit, w.runOf(commit), w.mainRuns(commit));
          break;
        }
        case "GetToTheDeploy": first.push(new ReachedItsDeploy({ commit, byHand: false })); begins(commit, w.runOf(commit), w.mainRuns(commit)); break;
        case "StartByHand": first.push(new ReachedItsDeploy({ commit, byHand: true })); { const run = crypto.randomUUID(); begins(commit, run, byHand(w, commit, run)); break; }
        case "StopRun": case "LoseTrack": {
          outside.says.set(begun.get(commit)!.run, command._tag === "LoseTrack" ? says.cannotTell : says.stopped);
          if (command._tag === "LoseTrack") { first.push(new LostTrack({ commit })); break; }
          if (command.itsDeploy) outside.unstoppable.add(steps.get(commit)!);
          begun.get(commit)!.stopped = true;
          first.push(new RunStopped({ commit, deployMayStillWork: command.itsDeploy !== undefined }));
          break;
        }
        case "FindOutItWasStopped":
          outside.says.set(begun.get(commit)!.run, "terminated");
          begun.get(commit)!.stopped = true;
          first.push(new RunStopped({ commit, deployMayStillWork: false }));
          mock.timers.tick(5_000);
          break;
        case "EndDeploy": w.end(steps.get(commit)!, command.how);
      }
      await w.still();
      // The next commit has a new host again, or the old name.
      Object.assign(outside, { version: "1.2.3", deploy: "deploy" });
      const did = happened.slice(from), all = did.flatMap(seen), now = [...begun].map(([one, it]) => shows(one, it));
      return [...first, ...all, ...now.flatMap(({ deploy }) => deploy), ...now.flatMap(({ run }) => run)];
    },
    log: async () => (await w.log()).join("\n"),
  };
};

// ── Tables ──────────────────────────────────────────────────────────────────

export const runsAgain = async ({ isNew, before, startedByHand }: Next): Promise<ReadonlyArray<string>> => {
  const w = world(), { outside } = w;
  const run = async (by: string, app: string, readme?: string) => { w.commit(by, app, readme); await w.lands(by); return w.mainRuns(by); };
  if (before === "the secret changed while the deploy ran") outside.secretChangedTo = "two";
  if (before === "the deploy failed") outside.held.add("Ada deploy");
  const first = run("Ada", "v1");
  await w.still();
  if (before === "the deploy failed") w.end("Ada deploy", "fails half way");
  await first;
  if (before === "somebody started the last commit again by hand") await byHand(w, "Ada");
  if (before === "Bob changed a file, and this changes it back") await run("Bob", "v2");
  const older = before === "somebody deployed an older commit by hand";
  if (older) { await run("Bob", "v2"); await byHand(w, "Ada"); }
  if (isNew === "the deploy's secret") { outside.secret = "two"; outside.secretChangedTo = undefined; }
  if (isNew === "the account it deploys to") outside.account = "f".repeat(32);
  w.happened.length = 0;
  await (startedByHand ? byHand(w, "Ada") : run("Cid", isNew === "a file that every step reads" ? "v3" : older ? "v2" : "v1", isNew === "a file that no step reads" ? "2" : ""));
  return w.happened.flatMap(({ did, step }) => (did === "starts" ? [step] : []));
};

export const deploys = async ({ startedBy, on, landed }: Run): Promise<string> => {
  const main = on === "trunk" ? "trunk" : "main", w = world(main), revision = w.commit("Ada", "v1"), feature = "refs/heads/feature";
  w.outside.head = revision;
  if (landed === "yes, without a queue, and it fails its check") { w.outside.fails.add("Ada check"); await w.landsFirst("Ada"); } else if (landed === "yes") await w.lands("Ada");
  const created: object[] = [], workflow = { create: async ({ params }: { params: object }) => { created.push(params); } } as never, { index } = w;
  const environment = { ...w.environment(), EFFECT_CI_EVENTS_SECRET: "secret" }, hasLanded = async (...commit: [string, string, string]) => index.landed(...commit);
  // What each of them asks the host to run. `refused`: the host says no. It would still have to deploy nothing if it ran.
  let ran: object = { ref: on === "another branch" ? feature : w.ref, revision }, refused = false;
  switch (startedBy) {
    case "a push": if (landed === "it waits to") ran = { ref: queueRef("main", revision), revision, queue: { base: "main" } }; break;
    case "somebody, by hand": {
      const asked = { repository: w.repository, ref: on === "another branch" ? feature : w.ref, revision };
      refused = !await remoteRunAllowed(environment, index, asked);
      ran = asked;
      break;
    }
    case "the schedule":
      refused = "skipped" in await startScheduledRun(environment, workflow, { repo: w.repo, cron: "0 3 * * *" }, 0, hasLanded);
      ran = created[0] ?? { ...ran, schedule: { cron: "0 3 * * *", scheduledTime: 0 } };
      break;
    case "an alert from outside": {
      const body = JSON.stringify({ type: "flag_changed", flag: "x", enabled: true }), headers = { "x-effect-ci-signature": await signature("secret", body) };
      const request = new Request(`https://host.example/events/${w.repo}`, { method: "POST", body, headers });
      refused = (await ingestEvent(request, environment, workflow, hasLanded, async () => ({ on: { default: ["FlagChanged"] } }))).status === "ignored";
      ran = created[0] ?? { revision, event: { type: "flag_changed", payload: {} } };
    }
  }
  await w.start("a-run", ran);
  const shipped = w.happened.some(({ did }) => did === "ships");
  if (refused) return shipped ? "is refused, and would deploy" : "doesn't run";
  return shipped ? "deploys" : w.happened.some(({ step, did }) => step === "check" && did === "starts") ? "runs, and deploys nothing" : "nothing runs";
};
