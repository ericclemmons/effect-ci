// One host in memory: its real runs (EffectCIWorkflow), its real records (host-object.ts, branch-supersede.ts) and its real
// answers. What is played: Git's storage, Workflows, Durable Objects, and Containers, whose checks only say what they read.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { BranchState, runSuperseded, type BranchEvent } from "../../../../packages/cloudflare/src/branch-supersede.ts";
import * as CIInternal from "@effect-ci/ci/internal";
import { dispatchArtifactsPush, startArtifactsBranchRun, startLandedRun, startQueueRun, type Answered, type RunIndex } from "../../src/artifacts-push.ts";
import { plannedSteps } from "../../src/plan.test-support.ts";
import { answering, run, type Platform } from "../../src/standalone-run.test-support.ts";
registerHooks({ resolve: (specifier, context, next) => specifier === "cloudflare:workers"
  ? { url: "data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}};export const waitUntil=()=>{}", shortCircuit: true } : next(specifier, context) });
const { Host } = await import("../../src/host-object.ts") as any;

export type Files = Readonly<Record<string, string>>;
export const sha = (text: string) => createHash("sha1").update(text).digest("hex");
export const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
    delete: async (keys: string | ReadonlyArray<string>) => [keys].flat().map(name => values.delete(name)).some(Boolean),
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};
export const account = "0db135ec469e2f216fcea26426f29755", url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git", main = "refs/heads/main";
export type Started = { readonly id: string; readonly params: { readonly revision: string } };
export type Options = { /** False: main has no merge queue. */ readonly queue?: boolean; readonly always?: boolean; readonly names?: ReadonlyArray<string>; readonly asks?: boolean | "test";
  /** What else the trace of `test` says. Paths are the checkout's. */ readonly trace?: { readonly reads?: ReadonlyArray<string>; readonly readDirs?: ReadonlyArray<string>; readonly answers?: object; readonly incomplete?: string };
  /** False: no push asks whether an earlier run answers it, so only its run does. */ readonly early?: boolean; readonly shared?: boolean; readonly first?: object; readonly two?: boolean | "smoke.txt";
  /** `test` runs after a step that is given a secret, or one that only main runs. */ readonly login?: boolean | "on main";
  /** The host plans with no Container: what `ci.ts` asks for on another branch than main, given what it asks for when it is as described below. */ readonly sandbox?: (plan: any) => object;
  /** `ci.ts` runs in its own CI.image, built from `Dockerfile` in .agents; the host has every image. `imaged`: only these steps ask for it. */ readonly image?: true | { readonly imaged: ReadonlyArray<string> } };
export const label = "image-0123456789ab", asksImage = { message: `CI_IMAGE_REQUIRED: this workflow runs in the host's "${label}" image (.agents/Dockerfile), not "default"` };

/** One host. `test` reads app.txt; `ship`, granted a secret, only runs on main and makes the commit's app.txt live;
 * `smoke` runs after it, reads smoke.txt, and fails on "red", which undoes what shipped. `shared`: only `test`, which the queue runs too. `first`: what else `test` is planned with. `two`: `lint` starts beside it, and reads app.txt too, or this file. */
export const host = ({ always = false, names = [], asks = false, trace = {}, early = true, shared = false, first = {}, two = false, login = false, sandbox, image }: Options = {}) => {
  const commits = new Map<string, Files>(), trees = new Map<string, ReadonlyArray<object>>(), parentsOf = new Map<string, ReadonlyArray<string>>(), store = new Host({ storage: storage() }, {});
  const artifacts = { get: async () => ({ info: async () => ({ defaultBranch: "main", remote: url }), log: async () => [],
    readCommit: async (id: string) => { const files = commits.get(id); if (!files) return null; const entries = Object.entries(files).filter(([name]) => name !== "Dockerfile").map(([name, text]) => ({ name, type: "blob", mode: "100644", hash: sha(text) })).concat(sandbox ? [{ name: ".agents", type: "tree", mode: "040000", hash: image ? `agents ${files["Dockerfile"]}` : "agents" }] : []), treeHash = sha(JSON.stringify(entries)); trees.set(treeHash, entries); return { treeHash, parents: parentsOf.get(id) ?? [] }; },
    readTree: async (hash: string) => hash.startsWith("agents") ? [{ name: "ci.ts", type: "blob", mode: "100644", hash: "ci" }, ...(image ? [{ name: "Dockerfile", type: "blob", mode: "100644", hash: hash.replace("agents", "docker") }] : [])] : trees.get(hash) ?? null, readBlob: async (hash: string) => hash.startsWith("docker ") ? hash.includes("unread") ? null : new Blob([`FROM ${hash.slice(7)}\n`]) : new Blob(["export default 1"]),
    createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) } as unknown as Artifacts;
  /** The events a run waits for when another one is still at its check. */
  const events = new Map<string, { readonly sent: Promise<void>; readonly send: () => void }>();
  const eventOf = (type: string) => events.get(type) ?? events.set(type, (() => { let send = () => {}; const sent = new Promise<void>(resolve => { send = resolve; }); return { sent, send: () => send() }; })()).get(type)!;
  const branches = new Map<string, object>(), asked: string[] = [];
  const branch = (id: string) => branches.get(id) ?? branches.set(id, (() => {
    const listeners = new Set<(event: BranchEvent) => void>(), state = new BranchState(storage()), update = state.update.bind(state), latest = state.latest.bind(state), push = state.push.bind(state);
    return Object.assign(state, { push: async (commit: string, replaced?: string) => { const before = await push(commit, replaced); if (before !== commit && await state.head() === commit) for (const tell of listeners) tell({ head: commit }); return before; }, latest: async (key: never, run: never, ...more: []) => { asked.push(String(run)); keys.push(key); return latest(key, run, ...more); }, nudge: async () => {}, listeners, update: async (id: string, patch: never) => { await update(id, patch); const attempt = await state.attempt(id); if (attempt && attempt.state !== "running") { for (const tell of listeners) tell({ attempt }); for (const { event } of await state.waiters(id)) eventOf(event).send(); await state.told(id); } } });
  })()).get(id)!;
  const status = new Map<string, string>(), created: Started[] = [], plans: string[] = [], keys: string[] = [];
  const workflow = {
    create: async (made: Started) => { if (status.has(made.id)) throw Error("instance.already_exists"); status.set(made.id, "queued"); created.push(made); },
    get: async (id: string) => { if (!status.has(id)) throw Error("instance.not_found"); return { status: async () => ({ status: status.get(id), output: { nodes: [{ id: "test", status: "complete" }] } }) }; },
  } as never;
  const index = Object.fromEntries(["runFor", "setRunFor", "landed", "setLanded", "landings", "landedFirst", "keptPlan", "keepPlan", "startPlan", "endPlan", "plansGoing", "answeredBy", "setAnswered", "setPendingMerge", "takePendingMerge"]
    .map(name => [name, store[name].bind(store)])) as unknown as Required<RunIndex> & { endPlan(repo: string, ref: string, run: string): Promise<void>; keptPlan(repo: string, ref: string): Promise<{ readonly commit: string } | undefined>; keepPlan(repo: string, ref: string, plan: object): Promise<void> };
  const environment = { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ...(image ? { EFFECT_CI_DEPLOY_ACCOUNT_ID: account } : {}), ARTIFACTS: artifacts, EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: "one", hosts: ["api.example.com"] }) };
  const planned = (skipped: object) => JSON.stringify({ plan: plannedSteps([...(login ? [{ id: "login", target: "login", dependencies: [], after: [], secrets: ["TOKEN"], ...(login === "on main" ? skipped : {}) }] : []), { id: "test", target: "test", dependencies: [], after: login ? ["login"] : [], ...(always ? { always } : {}), ...first }, ...(two ? [{ id: "lint", target: "lint", dependencies: [], after: [] }] : []), ...(shared ? [] : [
    { id: "ship", target: "ship", dependencies: [], after: ["test"], secrets: ["TOKEN"], ...skipped }, { id: "smoke", target: "smoke", dependencies: [], after: ["ship"], ...skipped }])]) });
  const onlyOnMain = { condition: { _tag: "ref", oneOf: [main] } };
  if (sandbox) Object.assign(environment, { LOADER: { load: () => ({ getEntrypoint: () => ({ plan: async (_goals: unknown, _cwd: unknown, event: { readonly name: string; readonly ref?: string }, ...more: ReadonlyArray<unknown>) => {
    plans.push(`${event.name} ${event.ref}`);
    if (image && !more.includes(label)) return { needed: [], refusals: [], planned: JSON.stringify({ plan: { ...JSON.parse(planned({})).plan, error: asksImage }, ...(image === true ? {} : image) }) };
    return { needed: [], refusals: [], planned: event.name !== "push" ? planned(onlyOnMain) : event.ref === main ? planned({}) : JSON.stringify({ plan: sandbox(JSON.parse(planned(onlyOnMain)).plan) }) };
  } }) }) } });
  let waits = () => {};
  const live: string[] = [], name = crypto.randomUUID();
  /** What a step of a commit waits for before it ends, and whether it then fails. */
  const holds = new Map<string, { readonly reached: () => void; readonly until: Promise<boolean> }>();
  const platform = (ran: string[] = [], skipped = {}): Platform => ({
    plan: () => planned(skipped), environment, store: { ...index, ...(image ? { useImage: async () => `registry.cloudflare.com/${account}/acme-ci-images@sha256:${"d".repeat(64)}` } : {}), get: (workflow as any).get, forRepository: async () => [] },
    tracesPlan: true, object: (name, id) => name === "Branch" ? branch(id) : undefined, onApproval: () => "approved", onWait: type => { waits(); return eventOf(type).sent; },
    onLaunch: async ({ stepId, command, root, cwd, supersede }, options) => {
      if (!supersede) return;
      const files = commits.get(supersede.commit)!, plan = stepId === "project workflow", reads = [`${root}/${plan ? ".agents/ci.ts" : stepId === "smoke" || stepId === "lint" && two === "smoke.txt" ? "smoke.txt" : "app.txt"}`];
      const asking = (asks === "test" ? stepId === "test" : asks && stepId === "ship") && !command.includes(CIInternal.approvedRequestPrefix), exitCode = asking ? 4 : stepId === "smoke" && files["smoke.txt"] === "red" ? CIInternal.checkExit.own : 0;
      const { listeners } = options.coordinator as unknown as { readonly listeners: Set<(event: BranchEvent) => void> };
      let ended = exitCode;
      return runSuperseded({ ...options, subscribe: async listener => { listeners.add(listener); return async () => { listeners.delete(listener); }; } }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit, variables: supersede.variables, interrupt: async () => {},
        execute: async () => {
          const hold = asking ? undefined : holds.get(`${stepId} ${supersede.commit}`);
          if (hold) { hold.reached(); if (!asking && !plan) ran.push(stepId); }
          if (await hold?.until) return { exitCode: ended = CIInternal.checkExit.own, stdout: "", stderr: "" };
          if (plan) return { exitCode: 0, stdout: "", stderr: `planned ${createHash("sha256").update(planned(skipped)).digest("hex")}\n` };
          if (!asking && !hold) ran.push(stepId);
          if (stepId === "ship" && !asking) live.push(files["app.txt"]!);
          if (stepId === "smoke" && exitCode) live.push(live.at(-2)!);
          return { exitCode, stdout: "", stderr: asking ? `${CIInternal.approvalRequestMarker}${JSON.stringify({ stepId, title: "Ship?", summary: "", key: "0123456789abcdef" })}\n` : "" };
        },
        readFile: async (path: string) => path.includes("variables-") ? JSON.stringify(stepId === "test" ? names : []) : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: ended, incomplete: null, followed: true, reads, readDirs: [], writes: [], ...(stepId === "test" ? { ...trace, reads: [...reads, ...(trace.reads ?? []).map(path => `${root}/${path}`)], readDirs: (trace.readDirs ?? []).map(path => `${root}${path}`) } : {}) }) });
    } });
  const answered: Answered = Object.assign((...asked: Parameters<Answered>) => answering(platform())(...asked), { started: answering(platform()).started! });
  const atPush = early ? answered : undefined;
  /** The checks of a run the host started. */
  const execute = async ({ id, params }: Started) => {
    const ran: string[] = [];
    status.set(id, "running");
    const { failure } = await run(params, platform(ran, "queue" in params ? { condition: { _tag: "event", oneOf: ["Push"] } } : {}), id);
    status.set(id, failure ? "errored" : "complete");
    return ran;
  };
  let count = 0;
  const started = async (start: Promise<object | undefined>) => { const before = created.length, result = await start; assert.ok(result); return "answered" in result ? undefined : created.slice(before)[0]; };
  /** The queue's run of a commit, and main's once it landed: the checks each ran, or "answered". */
  const queue = async (revision: string) => { const made = await started(startQueueRun(environment, workflow, index, "app", "main", revision, atPush)); return made ? execute(made) : "answered"; };
  const land = async (revision: string, first = false) => { await index.setLanded("app", "main", revision, first); return started(startLandedRun(environment, workflow, index, "app", "main", revision, atPush)); };
  const commit = (files: Files = {}, ...parents: string[]) => { const id = sha(`${name} ${count++}`); commits.set(id, { "app.txt": "v1", "smoke.txt": "1", "README.md": "1", ...files }); parentsOf.set(id, parents); return id; };
  return { commit, platform, queue, /** The next time a run waits for another one's check. */ waiting: () => new Promise<void>(resolve => { waits = resolve; }), /** Main's coordinator fails its next call of `method`. */ branchFails: (method: "push") => {
      const [state] = [...branches].filter(([id]) => /branch/.test(id) && /main/.test(id)).map(([, each]) => each as BranchState), works = state!.push.bind(state!);
      state![method] = async () => { state![method] = works; throw Error("the object restarted"); };
    }, land, execute, live, asked, plans, keys, answered, index, workflow, created, environment, status,
    /** Queued, landed, and main's run done. */
    push: async (revision: string) => { const checked = await queue(revision), made = await land(revision); return [checked, made ? await execute(made) : "answered"]; },
    branch: async (revision: string, name = "feature") => { const made = await started(startArtifactsBranchRun(environment, workflow, index, "app", `refs/heads/${name}`, revision, atPush)); return made ? execute(made) : "answered"; },
    /** Its run on the branch, made and not started yet. */
    made: (revision: string) => started(startArtifactsBranchRun(environment, workflow, index, "app", "refs/heads/feature", revision, atPush)),
    /** Artifacts tells the host of a push, some time after it. */
    told: (revision: string, before: string, name = "feature") => dispatchArtifactsPush({ type: "cf.artifacts.repo.pushed", source: { namespace: "acme", repoName: "app" }, payload: { ref: `refs/heads/${name}`, before, after: revision } }, environment, workflow, index, atPush),
    byHand: async (revision: string, more: object = { force: true }) => execute({ id: `by-hand-${name}-${count++}`, params: { trigger: "remote", repository: url, ref: main, revision, ...more } as never }),
    hold: (revision: string, step = "ship") => { let reached = () => {}, release = (_fails = false) => {}; const at = new Promise<void>(resolve => { reached = resolve; }); holds.set(`${step} ${revision}`, { reached, until: new Promise(resolve => { release = (fails = false) => resolve(fails); }) }); return { reached: at, release }; },
    landRaw: async (revision: string) => { await index.setLanded("app", "main", revision); return started(startLandedRun(environment, workflow, index, "app", "main", revision)); } };
};
