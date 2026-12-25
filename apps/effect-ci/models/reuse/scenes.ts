// Plays ../../domain/reuse/scenes.ts on the host's real code, in world.ts.
import type { BranchState } from "../../../../packages/cloudflare/src/branch-supersede.ts";
import { generateKeyPairSync } from "node:crypto";
import type { Story } from "../../domain/reuse/scenes.ts";
import { rebased, startArtifactsBranchRun } from "../../src/artifacts-push.ts";
import { issueHostReceipts, queueNamespace, reuseNamespacesOf, trustedEvidence } from "../../src/check-receipts.ts";
import { host, main, url, type Files, type Options } from "./world.ts";

const id = { answers: { "its commit": "", "nothing more": "" } }, secret = { first: { secrets: ["TOKEN"] } };
const token = (value: string) => ({ EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value, hosts: ["api.example.com"] }) });
/** What the words of the tables mean: what the check is, what the other commit has, and what is different on the host by then. */
const words: Record<string, readonly [check: Options, other?: Files, host?: object]> = {
  "nothing, it is an empty commit": [{}],
  "a file the check didn't read": [{}, { "README.md": "2" }],
  "nothing, but a month went by": [{}],
  "a file it read": [{}, { "app.txt": "v2" }],
  "a file it looked for in vain is there now": [{ trace: { reads: ["config.json"] } }, { "config.json": "{}" }],
  "a folder it listed has one more file": [{ trace: { readDirs: [""] } }, { "new.txt": "1" }],
  "the image it runs in": [{ image: true }, { Dockerfile: "node:26" }],
  "nothing, but the host's Effect CI was updated": [{}, {}, { EFFECT_CI_CLI_VERSION: "9.9.9" }],
  "nothing, but the check's secret has a new value": [secret, {}, token("two")],
  "it uses the commit's id": [{ names: ["EFFECT_CI_REVISION"], trace: id }],
  "it reads the commit's history": [{ names: ["EFFECT_CI_REVISION"], trace: { ...id, reads: [".git/logs/HEAD"] } }],
  "it reads which branch it is on": [{ names: ["GITHUB_REF"], trace: id }],
  "it reads whether a push or the queue started it": [{ names: ["EFFECT_CI_EVENT"], trace: id }],
  "it is given a secret": [secret],
  "it is given a secret, and uses the commit's id": [{ ...secret, trace: id }],
  "it asks a person": [{ asks: "test" }],
  "nobody knows what it read": [{ trace: { incomplete: "it can't be watched" } }],
  "it is marked CI.always": [{ always: true }],
  "it didn't pass": [{}],
};
const world = (options: Options) => {
  const at = host({ shared: true, sandbox: plan => plan, ...options });
  /** `ran`: the checks that each run started, or that no run did. */
  const did = (...ran: ReadonlyArray<ReadonlyArray<string> | string>) => { const times = ran.flat().filter(step => step === "test").length;
    return times > 1 ? "runs twice" : times && ran.length > 1 && !ran[0]!.includes("test") ? "runs on main" : times ? "runs" : ran.every(one => one === "answered") || options.early === false ? "reused" : "reused, in a run"; };
  /** The queue checks it, on top of what main is by now, and once it landed main's own run does. */
  const lands = async (revision: string, pushedAs?: string) => {
    if (pushedAs) await rebased(at.index, "app", pushedAs, revision);
    const queued = await at.queue(revision), run = at.created.filter(({ params }) => params.revision === revision).at(-1);
    if (run && at.status.get(run.id) === "errored") return did(queued);
    const made = await at.land(revision);
    return did(queued, made ? await at.execute(made) : "answered");
  };
  return { ...at, did, lands, pushes: async (who: string, revision: string) => did(await at.branch(revision, who)) };
};

/** A row of a table: what the check does in each of its places. `as`: also when the very same commit lands. */
export const everywhere = async (row: string, early: boolean, as: ReadonlyArray<"as it is"> = []) => {
  const [options, other = {}, by] = words[row]!, answers: string[] = [], now = Date.now, own = options.image ? { Dockerfile: "node:24" } : {};
  for (const [before, after] of [["branch", "same branch"], ...as.map(as => ["branch", as] as const), ["branch", "main"], ["main", "new branch"], ["main", "main"]] as const) {
    const { commit, pushes, lands, hold, environment } = world({ ...options, early }), first = commit(own), then = after === "as it is" ? first : commit({ ...own, ...other });
    await lands(commit({ ...own, "app.txt": "v0" }));
    if (row === "it didn't pass") hold(first, "test").release(true);
    await (before === "branch" ? pushes("ada", first) : lands(first));
    Object.assign(environment, by);
    if (row.includes("a month")) Date.now = () => now() + 30 * 24 * 60 * 60 * 1000;
    answers.push(await (after === "same branch" ? pushes("ada", then) : after === "new branch" ? pushes("bob", then) : lands(then, after === "main" && before === "branch" ? first : undefined)));
    Date.now = now;
  }
  return answers;
};

export const played = async (story: Story, early: boolean) => {
  const images = story.some(([what]) => what.includes("image")), node = (version: number) => images ? { Dockerfile: `node:${version}` } : {};
  const { commit, pushes, lands, queue, byHand, hold, did } = world({ early, ...(images ? { image: true } : {}) }), told: Array<readonly [string, string]> = [], last = new Map<string, string>();
  await lands(commit({ ...node(24), "app.txt": "v0" }));
  for (const [what] of story) {
    const [, version] = /(v\d)/.exec(what)!, who = what.split(" ")[0]!.toLowerCase();
    const files = { ...node(what.includes("another image") ? 26 : 24), "app.txt": version!, ...(what.includes("README") ? { "README.md": "2" } : {}) }, same = last.get(JSON.stringify(files));
    // By hand, the commit that has these files already.
    const revision = same && (what.includes("by hand") || what.includes("very commit")) ? same : commit(files);
    last.set(JSON.stringify(files), revision);
    hold(revision, "test").release(what.includes("fails"));
    told.push([what, what.includes("never lands") ? did(await queue(revision)) : what.includes("by hand") ? did(await byHand(revision, { force: true, ref: what.includes("on main") ? main : "refs/heads/ada" }))
      : what.includes("lands") ? await lands(revision) : await pushes(who, revision)]);
  }
  return told;
};

/** What became of the check that was at work, and what the later run did. */
export const meanwhile = async (what: string, early: boolean) => {
  const { commit, lands, branch, land, execute, created, hold, waiting, platform, index, workflow, environment, answered, status, did } = world({ early });
  // Main ran it before, so what it reads is known.
  if (!what.includes("first time ever")) await lands(commit());
  const other = what.includes("something else"), older = commit({ "app.txt": "v2" }), later = commit(other ? { "app.txt": "v2", "README.md": "2" } : { "app.txt": "v3" });
  const late = what.includes("hears of the older push last"), [first, second] = late ? [later, older] : [older, later], held = hold(first, "test"), waits = waiting();
  const start = async (revision: string, before?: string) => { await startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/ada", revision, early || late ? answered : undefined, before); return execute(created.at(-1)!); };
  const one = what.startsWith("main") ? execute((await land(first))!) : start(first, late ? older : undefined);
  await Promise.race([held.reached, one]);
  const run = created.at(-1)!.id, two = what.startsWith("main") ? execute((await land(second))!) : what.includes("Bob") ? branch(second, "bob") : start(second);
  let waited = false;
  await Promise.race([two, waits.then(() => { waited = true; })]);
  const stops = what.includes("somebody stops");
  if (stops) { await (platform().object!("Branch", JSON.stringify(["branch", url, "ada"])) as BranchState).ended(run); await two; }
  // Time to be stopped by mistake.
  else for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  held.release(what.includes("fails"));
  await one;
  const ran = did(await two), stopped = stops || status.get(run) === "errored" && !what.includes("fails");
  return [stopped ? "is stopped" : "goes on", !waited ? ran : ran !== "runs" ? "waits for it, and takes its pass" : "waits for it, then runs"];
};

const key = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })), EFFECT_CI_ARTIFACTS_NAMESPACE: "acme" };
/** Who takes the word of `writer`, of all the runs that come later. */
export const believed = async (writer: string) => {
  const [one, other] = ["1".repeat(40), "2".repeat(40)], remote = (more: object) => ({ trigger: "remote", repository: url, revision: one, ...more });
  const queued = (revision: string) => remote({ revision, ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } });
  const writers: Record<string, object> = { "the queue's run of a commit": queued(one), "the queue's run of another commit, changed to name this one": queued(other),
    "a run of a branch": remote({ ref: "refs/heads/ada" }), "main's own run": remote({ ref: main }), "a run by hand": remote({ ref: main, force: true }) };
  const readers: Record<string, readonly [object, landed?: true]> = { "main's run of that commit, once it landed": [remote({ ref: main }), true], "main's run of that commit, before it landed": [remote({ ref: main })],
    "main's run of another commit": [remote({ ref: main, revision: other }), true], "the queue's run of that commit": [queued(one)], "the queue's run of another commit": [queued(other)], "a branch's run of that commit": [remote({ ref: "refs/heads/bob" }), true] };
  const kept: Array<{ claim: { subject: object } }> = [];
  const exports = { Host: { getByName: () => ({ add: async (_repo: string, _key: string, receipt: typeof kept[number]) => { kept.push(receipt); }, forRepository: async () => kept }) } };
  const says = JSON.stringify({ subject: { workflowId: "ci", stepId: "test", task: "test", command: "test", scope: "inputs" }, evidence: { root: ".", inputs: {}, env: {}, set: [] } });
  await issueHostReceipts(key, exports, { repository: url }, "a-run", says, reuseNamespacesOf(writers[writer]!, main, true).own, "image");
  if (writer.includes("changed")) for (const { claim } of kept) claim.subject = { ...claim.subject, namespace: queueNamespace(one) };
  const who: string[] = [];
  for (const [name, [reader, landed]] of Object.entries(readers)) if ((await trustedEvidence(key, exports, { repository: url }, reuseNamespacesOf(reader, main, !!landed), "image")).length) who.push(name);
  return who;
};
