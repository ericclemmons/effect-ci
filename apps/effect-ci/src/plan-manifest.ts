import { candidate, planInIsolate, type IsolatePlan, type PlanRefused } from "./plan-isolate.ts";
import type { CommitEntry } from "./plan-files.ts";
import { planSdkVersion } from "./plan-sdk.generated.ts";
import { runEventName, type RunEventSource } from "./deploy-credentials.ts";
import type { EventSpec } from "./plan-runtime.ts";

/**
 * A commit's workflow manifest: what its `.agents/ci.ts` plans and handles, made with no Container
 * (plan-isolate.ts). The push makes it as the run starts (artifacts-push.ts), so the run's
 * `project workflow` step finds it made; an event for the landed default-branch head reads which
 * events it handles from it.
 *
 * Kept two ways. By the commit: its own plan. And by the content of its ci.ts, with everything the
 * plan read: a later commit with the same files there takes it, like any step whose inputs are
 * unchanged. Both by the planner's content, the event, the goals and the image, so a changed ref
 * plans again; a host deploy or a release that leaves the planner alone doesn't.
 *
 * Plans by content belong to who made them (`scopes`): a branch's own, or main's. Only the landed
 * run of a commit gives main its plans (landManifests), so main never takes one from a commit that
 * hasn't landed. A manifest is no receipt input: what it lists still runs, or reuses a receipt by its own reads.
 */
export interface WorkflowManifest extends IsolatePlan {
  /** Which event tags each exported workflow handles: its `CI.on({ … })` keys, or "all" (CI.workflow). */
  readonly on: Readonly<Record<string, ReadonlyArray<string> | "all">>;
  /** What the plan read, with the Git object it had there. */
  readonly inputs: Readonly<Record<string, string>>;
  /** An earlier commit's plan: this commit has the same inputs. */
  readonly reused?: true;
}

/** The event a run's plan is for: what runEnvironment gives a plan Container, with a merge-queue
 * candidate's own commit left out, so the next candidate with the same files has the same plan. */
export const planEvent = (run: RunEventSource & { readonly queue?: { readonly base?: unknown } }): EventSpec | undefined => {
  const event = runEventName(run);
  if (!event) return undefined;
  if (run.event) return { ...event, payload: run.event.payload };
  if (run.schedule) return { ...event, payload: run.schedule };
  if (!run.queue) return event;
  const ref = event.ref!.replace(/[a-f0-9]{40}$/, candidate);
  return { name: event.name, ref, payload: { merge_group: { base_ref: `refs/heads/${String(run.queue.base)}`, head_ref: ref, head_sha: candidate } } };
};

/** Whose plans by content a run reads, and where it keeps its own; undefined keeps none. */
export interface ManifestScopes { readonly own?: string; readonly reads: ReadonlyArray<string> }
const landedScope = "landed";
/** A branch reads its own and main's. Main and a queue candidate read main's and keep none: landManifests does, once landed. */
export const manifestScopes = (ref: string | undefined, main: string): ManifestScopes =>
  ref?.startsWith("refs/heads/") && ref !== main ? { own: ref, reads: [ref, landedScope] } : { reads: [landedScope] };

export interface ManifestStore {
  readonly manifest: (repo: string, key: string) => Promise<WorkflowManifest | undefined>;
  readonly setManifest: (repo: string, key: string, manifest: WorkflowManifest) => Promise<void>;
}

const making = new Map<string, Promise<WorkflowManifest | PlanRefused>>();
const refused = (plan: object): plan is PlanRefused => "refused" in plan;

/** The pushed commit's files, read from its Artifacts repository. */
const artifactsFiles = async (repository: ArtifactsRepo, revision: string) => {
  const commit = await repository.readCommit(revision);
  if (!commit) throw new Error(`Artifacts has no commit ${revision}`);
  const trees = new Map<string, Promise<ReadonlyArray<{ name: string; type: string; hash: string }> | undefined>>();
  const tree = (hash: string) => {
    let entries = trees.get(hash);
    if (!entries) trees.set(hash, entries = repository.readTree(hash).then(value => value ?? undefined));
    return entries;
  };
  const at = async (path: string): Promise<{ readonly type: string; readonly hash: string } | undefined> => {
    let entry = { type: "tree", hash: commit.treeHash };
    for (const name of path === "" ? [] : path.split("/")) {
      const next = entry.type === "tree" ? (await tree(entry.hash))?.find(item => item.name === name) : undefined;
      if (!next) return undefined;
      if (next.type !== "tree" && next.type !== "blob" && next.type !== "exec") throw new Error(`${path} goes through a ${next.type} (${name}), which the sandbox doesn't follow`);
      entry = next;
    }
    return entry;
  };
  const names = async (hash: string) => ((await tree(hash)) ?? []).map(item => item.name);
  return {
    read: async (path: string): Promise<CommitEntry> => {
      const entry = await at(path);
      if (!entry) return { absent: true };
      if (entry.type === "tree") return { dir: await names(entry.hash) };
      const blob = await repository.readBlob(entry.hash);
      if (!blob) throw new Error(`Artifacts has no content for ${path}`);
      if (blob.size > maxFileBytes) throw new Error(`${path} is over ${maxFileBytes / 1024 / 1024} MiB`);
      return { file: new Uint8Array(await blob.arrayBuffer()) };
    },
    /** What a plan that read `path` depends on: a file's content, a folder's names, or that it isn't there. */
    input: async (path: string): Promise<string> => {
      const entry = await at(path);
      return !entry ? "absent" : entry.type === "tree" ? JSON.stringify(await names(entry.hash)) : entry.hash;
    },
  };
};
const maxFileBytes = 4 * 1024 * 1024;

interface PlanOf {
  readonly workflowPath: string;
  readonly goals: ReadonlyArray<string>;
  readonly cwd: string;
  /** The run's event (planEvent): a CI.on workflow's plan is its handler's for this event. */
  readonly event?: EventSpec | undefined;
  /** The CI.image the run is in; none is the host's default. */
  readonly image?: string | undefined;
}
const keyOf = (plan: PlanOf, of: ReadonlyArray<string>) =>
  JSON.stringify(["manifest-v4", planSdkVersion, ...of, plan.image ?? "default", plan.workflowPath, plan.goals, plan.cwd, plan.event ?? null]);
const commitKey = (plan: PlanOf, revision: string) => keyOf(plan, ["commit", revision]);
const contentKey = (plan: PlanOf, scope: string, workflow: string) => keyOf(plan, ["content", scope, workflow]);

/**
 * The commit's manifest for `goals` and `workflowPath`: stored, being made in this isolate, an
 * earlier commit's with the same inputs, or made now; or why it can't be made with no Container
 * (an npm import, the limits).
 */
export const workflowManifest = (options: PlanOf & {
  readonly loader: WorkerLoader;
  readonly artifacts: Artifacts;
  readonly store: ManifestStore;
  readonly repo: string;
  readonly revision: string;
  readonly scopes?: (main: string) => ManifestScopes;
}): Promise<WorkflowManifest | PlanRefused> => {
  const { store, repo, revision } = options;
  const key = commitKey(options, revision);
  const memo = `${repo}\n${key}`;
  let made = making.get(memo);
  if (made) return made;
  made = (async () => {
    const started = Date.now();
    const log = (how: string, more: object = {}) => console.info("[phase] manifest", { revision, how, ms: Date.now() - started, ...more });
    const stored = await store.manifest(repo, key).catch(() => undefined);
    if (stored) { log("stored"); return stored; }
    using repository = await options.artifacts.get(repo);
    const [files, info] = await Promise.all([artifactsFiles(repository, revision), options.scopes ? repository.info() : undefined]);
    const scopes = info && options.scopes!(`refs/heads/${info.defaultBranch || "main"}`);
    const keep = async (manifest: WorkflowManifest) => {
      await Promise.all([store.setManifest(repo, key, manifest),
        scopes?.own && !manifest.reused ? store.setManifest(repo, contentKey(options, scopes.own, manifest.inputs[options.workflowPath]!), manifest) : undefined])
        .catch(error => console.warn("[phase] manifest not stored", String(error)));
      return manifest;
    };
    if (scopes) {
      const workflow = await files.input(options.workflowPath);
      const found = await Promise.all(scopes.reads.map(scope => store.manifest(repo, contentKey(options, scope, workflow)).catch(() => undefined)));
      for (const earlier of found) {
        if (!earlier || !(await Promise.all(Object.entries(earlier.inputs).map(async ([path, had]) => await files.input(path) === had))).every(Boolean)) continue;
        log("reused");
        return keep({ ...earlier, reused: true });
      }
    }
    const plan = await planInIsolate({ loader: options.loader, read: files.read, workflowPath: options.workflowPath,
      goals: options.goals, cwd: options.cwd, ...(options.event ? { event: options.event } : {}), ...(options.image ? { image: options.image } : {}) });
    if (refused(plan)) { log("refused", { reason: plan.refused }); return plan; }
    const inputs = Object.fromEntries(await Promise.all([...plan.reads, ...plan.dirs].map(async path => [path, await files.input(path)] as const)));
    log("made", { reads: plan.reads.length, ...plan.timings });
    return keep({ ...plan, inputs, on: (plan.planned as { on?: WorkflowManifest["on"] }).on ?? {} });
  })();
  making.set(memo, made);
  // A failure or a miss is made again next time; a made manifest stays memoized for this isolate.
  made.then(value => { if (refused(value)) making.delete(memo); }, () => making.delete(memo));
  if (making.size > 64) making.delete(making.keys().next().value!);
  return made;
};

/** `revision` landed, and this is its landed run: its plans (its own, and its queue run's) become main's by content. */
export const landManifests = async (store: ManifestStore, repo: string, revision: string, plans: ReadonlyArray<PlanOf>): Promise<void> => {
  await Promise.all(plans.map(async plan => {
    const manifest = await store.manifest(repo, commitKey(plan, revision));
    if (!manifest) return;
    const { reused: _, ...own } = manifest;
    await store.setManifest(repo, contentKey(plan, landedScope, manifest.inputs[plan.workflowPath]!), own);
  }));
};
