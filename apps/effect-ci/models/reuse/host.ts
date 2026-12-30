// The host's real runs, records and answers (world.ts plays the outside). This file does to them what a command says.
import type { BranchState } from "../../../../packages/cloudflare/src/branch-supersede.ts";
import { Ran, Reused, Started, Stopped, TookAnEarlierPass, TookItsPass, Waits } from "../../domain/reuse/reuse.ts";
import type { places } from "../../domain/reuse/scenes.ts";
import { rebased, startArtifactsBranchRun } from "../../src/artifacts-push.ts";
import type { Command, CommandAtWork, Event, EventAtWork, Implementation } from "./contract.ts";
import { host, main, url, type Options } from "./world.ts";

export type Place = keyof typeof places;
/** What the check did, once for each run that could have: the queue's, and main's own. */
export type Did = "ran" | "reused" | "reused, in a run";

export const world = (options: Options) => {
  const at = host({ shared: true, sandbox: (plan) => plan, ...options });
  /** `ran`: the checks a run started, or that no run did. */
  const did = (ran: ReadonlyArray<string> | string): Did => ran.includes("test") ? "ran" : ran === "answered" || options.early === false ? "reused" : "reused, in a run";
  /** The queue checks it, on top of what main is by now, and once it landed main's own run does. */
  const lands = async (revision: string, pushedAs?: string): Promise<ReadonlyArray<Did>> => {
    if (pushedAs) await rebased(at.index, "app", pushedAs, revision);
    if (options.queue === false) { const made = await at.land(revision, true); return [did(made ? await at.execute(made) : "answered")]; }
    const queued = await at.queue(revision), run = at.created.filter(({ params }) => params.revision === revision).at(-1);
    if (run && at.status.get(run.id) === "errored") return [did(queued)];
    const made = await at.land(revision);
    return [did(queued), did(made ? await at.execute(made) : "answered")];
  };
  return { ...at, did, lands, pushes: async (who: string, revision: string) => [did(await at.branch(revision, who))] };
};

/** `early`: the host looks for a pass as soon as it gets a push, and not only in the run. */
export interface How { readonly early: boolean }
/** What main is before a scene, checked and with an answer of its own. */
const before = { "app.txt": "v0", Dockerfile: "node:24" };
/** One look at it is enough: the queue's pass counts for main's own run. */
const seen = (did: ReadonlyArray<Did>): ReadonlyArray<Event> => {
  const ran = did.filter((one) => one === "ran");
  return ran.length ? [...(did[0] === "ran" ? [] : [new Reused()]), ...ran.map(() => new Ran())] : [new Reused(did.includes("reused, in a run") ? { inARun: true } : {})];
};

export const passes = ({ early, queue, images }: How & { readonly queue: boolean; /** Its checks run in an image of the project. */ readonly images: boolean }): Implementation<Command, Event> => {
  const at = world({ early, queue, ...(images ? { image: true } : {}) }), last = new Map<string, string>();
  let ready: Promise<unknown> | undefined;
  return { send: async (command) => {
    await (ready ??= at.lands(at.commit(images ? before : { "app.txt": "v0" })));
    const { app, readme, image } = command, files = { ...(images ? { Dockerfile: image ? "node:26" : "node:24" } : {}), "app.txt": app, ...(readme ? { "README.md": "2" } : {}) }, key = JSON.stringify(files);
    const again = command._tag === "RunByHand" || command._tag === "LandOnMain" && command.theVeryCommit, revision = again && last.get(key) || at.commit(files);
    last.set(key, revision);
    at.hold(revision, "test").release("fails" in command && command.fails);
    switch (command._tag) {
      case "PushToBranch": return seen(await at.pushes(command.by.toLowerCase(), revision));
      case "LandOnMain": return seen(await at.lands(revision));
      case "QueueInVain": return seen([at.did(await at.queue(revision))]);
      case "RunByHand": return seen([at.did(await at.byHand(revision, { force: true, ref: command.on === "main" ? main : "refs/heads/ada" }))]);
    }
  } };
};

/** No check ends before a command says so. */
export const atWork = ({ early, firstTime }: How & { readonly firstTime?: boolean | undefined }): Implementation<CommandAtWork, EventAtWork> => {
  const { commit, lands, branch, land, execute, created, hold, waiting, platform, index, workflow, environment, answered, status } = world({ early });
  type Files = Pick<CommandAtWork, "app" | "readme">;
  interface Push { readonly files: Files; readonly by: string; readonly revision: string; readonly check: ReturnType<typeof hold>; run?: string; started?: true; ended?: true }
  const pushes: Push[] = [];
  let heard: EventAtWork[] = [], late: Push | undefined, ready: Promise<unknown> | undefined;
  /** Until nobody has anything more to do: time to be stopped by mistake, too. */
  const still = async () => { for (let turn = 0; turn < 60; turn++) await Promise.all([new Promise((resolve) => setImmediate(resolve)), crypto.subtle.digest("SHA-256", new Uint8Array(64))]); };
  const pushOf = ({ app, readme }: Files) => pushes.find(({ files }) => files.app === app && files.readme === readme)!;
  const made = ({ app, readme }: Files, by: string): Push => {
    const revision = commit({ "app.txt": app, ...(readme ? { "README.md": "2" } : {}) }), push: Push = { files: { app, ...(readme ? { readme } : {}) }, by, revision, check: hold(revision, "test") };
    pushes.push(push);
    return push;
  };
  /** The host does what it does with a push. */
  const goes = async (push: Push, start: () => Promise<ReadonlyArray<string> | string>) => {
    const at = created.length;
    let waits = false;
    void push.check.reached.then(() => { push.started = true; heard.push(new Started(push.files)); });
    void waiting().then(() => { waits = true; const other = pushes.filter((one) => one !== push && one.started && !one.ended).at(-1); if (other) heard.push(new Waits({ ...push.files, for: other.files })); });
    void start().then((ran) => { if (!ran.includes("test") && !(Array.isArray(ran) && push.run && status.get(push.run) === "errored")) heard.push(waits ? new TookItsPass(push.files) : new TookAnEarlierPass(push.files)); });
    await still();
    push.run = created[at]?.id;
  };
  const onAda = (push: Push, first: Push | undefined, asks: boolean) => { const at = created.length;
    return startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/ada", push.revision, asks ? answered : undefined, first?.revision).then(async () => created.length > at ? await execute(created[at]!) : "answered"); };
  return {
    send: async (command) => {
      // Main ran it before, so what it reads is known.
      await (ready ??= firstTime ? Promise.resolve() : lands(commit()));
      heard = [];
      switch (command._tag) {
        case "PushMeanwhile": {
          const push = made(command, command.by);
          if (command.hostHears) { late = push; break; }
          const first = command.by === "Ada" ? late : undefined;
          await goes(push, command.by === "Bob" ? () => branch(push.revision, "bob") : () => onAda(push, first, early || !!first));
          break;
        }
        case "LandMeanwhile": { const push = made(command, "main"); await goes(push, async () => { const run = await land(push.revision); return run ? execute(run) : "answered"; }); break; }
        case "HostHearsOfIt": { const push = pushOf(command); await goes(push, () => onAda(push, undefined, false)); break; }
        case "FinishCheck": { const push = pushOf(command); push.ended = true; push.check.release(command.result === "failed"); break; }
        case "StopCheck": {
          const push = pushOf(command);
          push.ended = true;
          await (platform().object!("Branch", JSON.stringify(["branch", url, push.by.toLowerCase()])) as BranchState).ended(push.run!);
        }
      }
      await still();
      const stopped = pushes.filter(({ run, ended }) => run && !ended && status.get(run) === "errored");
      for (const push of stopped) push.ended = true;
      // One that starts only to be stopped by the same push did nothing.
      const same = (one: Files, other: Files) => one.app === other.app && one.readme === other.readme;
      return [...stopped.map(({ files }) => new Stopped(files)), ...heard.filter((event) => event._tag !== "Started" || !stopped.some(({ files }) => same(files, event)))];
    },
    settle: async () => { for (const { check } of pushes) check.release(); await still(); },
  };
};
