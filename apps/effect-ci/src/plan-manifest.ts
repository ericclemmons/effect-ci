import { planInIsolate, type IsolatePlan } from "./plan-isolate.ts";
import { planSdkVersion } from "./plan-sdk.generated.ts";
import type { EventSpec } from "./plan-runtime.ts";

/**
 * A commit's workflow manifest: what its `.agents/ci.ts` plans and handles, made once per commit
 * with no Container (plan-isolate.ts) and kept by revision. The push makes it as the run starts
 * (artifacts-push.ts), so the run's `project workflow` step finds it made; an event for the landed
 * default-branch head reads which events it handles from it.
 *
 * Keyed by the commit's own revision: it is that commit's files, evaluated, never a guess about
 * another commit. It is no receipt input: what a plan lists still runs, or reuses a receipt by its own reads.
 */
export interface WorkflowManifest extends IsolatePlan {
  /** Which event tags each exported workflow handles: its `CI.on({ … })` keys, or "all" (CI.workflow). */
  readonly on: Readonly<Record<string, ReadonlyArray<string> | "all">>;
}

export interface ManifestStore {
  readonly manifest: (repo: string, key: string) => Promise<WorkflowManifest | undefined>;
  readonly setManifest: (repo: string, key: string, manifest: WorkflowManifest) => Promise<void>;
}

const making = new Map<string, Promise<WorkflowManifest | undefined>>();

/** The pushed commit's files, read from its Artifacts repository. */
const artifactsFiles = async (repository: ArtifactsRepo, revision: string) => {
  const commit = await repository.readCommit(revision);
  if (!commit) return undefined;
  const trees = new Map<string, Promise<ReadonlyArray<{ name: string; type: string; hash: string }> | undefined>>();
  const tree = (hash: string) => {
    let entries = trees.get(hash);
    if (!entries) trees.set(hash, entries = repository.readTree(hash).then(value => value ?? undefined));
    return entries;
  };
  return async (path: string) => {
    let hash = commit.treeHash;
    const parts = path.split("/");
    for (const name of parts.slice(0, -1)) {
      const entry = (await tree(hash))?.find(item => item.name === name && item.type === "tree");
      if (!entry) return undefined;
      hash = entry.hash;
    }
    const file = (await tree(hash))?.find(item => item.name === parts.at(-1) && (item.type === "blob" || item.type === "exec"));
    const blob = file && await repository.readBlob(file.hash);
    if (!blob || blob.size > 256 * 1024) return undefined;
    return new TextDecoder().decode(await blob.arrayBuffer());
  };
};

/**
 * The commit's manifest for `goals` and `workflowPath`: stored, being made in this isolate, or
 * made now. Undefined when it can't be made with no Container (an npm import, the limits).
 */
export const workflowManifest = (options: {
  readonly loader: WorkerLoader;
  readonly artifacts: Artifacts;
  readonly store: ManifestStore;
  readonly repo: string;
  readonly revision: string;
  readonly workflowPath: string;
  readonly goals: ReadonlyArray<string>;
  readonly cwd: string;
  /** The run's event: a CI.on workflow's plan is its handler's for this event. */
  readonly event?: EventSpec;
}): Promise<WorkflowManifest | undefined> => {
  const key = JSON.stringify(["manifest-v2", planSdkVersion, options.revision, options.workflowPath, options.goals, options.cwd, options.event ?? null]);
  const memo = `${options.repo}\n${key}`;
  let made = making.get(memo);
  if (made) return made;
  made = (async () => {
    const started = Date.now();
    const stored = await options.store.manifest(options.repo, key).catch(() => undefined);
    if (stored) {
      console.info("[phase] manifest", { revision: options.revision, stored: true, ms: Date.now() - started });
      return stored;
    }
    using repository = await options.artifacts.get(options.repo);
    const readFile = await artifactsFiles(repository, options.revision);
    if (!readFile) return undefined;
    const plan = await planInIsolate({ loader: options.loader, readFile, workflowPath: options.workflowPath, goals: options.goals, cwd: options.cwd,
      ...(options.event ? { event: options.event } : {}) });
    const manifest = plan && { ...plan, on: (plan.planned as { on?: WorkflowManifest["on"] }).on ?? {} };
    if (manifest) await options.store.setManifest(options.repo, key, manifest).catch(error => console.warn("[phase] manifest not stored", String(error)));
    console.info("[phase] manifest", { revision: options.revision, stored: false, ms: Date.now() - started, made: !!manifest,
      reads: plan?.reads.length, ...plan?.timings });
    return manifest;
  })();
  making.set(memo, made);
  // A failure or a miss is made again next time; a made manifest stays memoized for this isolate.
  made.then(value => { if (!value) making.delete(memo); }, () => making.delete(memo));
  if (making.size > 64) making.delete(making.keys().next().value!);
  return made;
};
