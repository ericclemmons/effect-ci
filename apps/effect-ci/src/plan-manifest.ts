import { planInIsolate, type IsolatePlan, type PlanRefused } from "./plan-isolate.ts";
import type { CommitEntry } from "./plan-files.ts";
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
  return async (path: string): Promise<CommitEntry> => {
    let entry = { type: "tree", hash: commit.treeHash };
    for (const name of path === "" ? [] : path.split("/")) {
      const next = entry.type === "tree" ? (await tree(entry.hash))?.find(item => item.name === name) : undefined;
      if (!next) return { absent: true };
      if (next.type !== "tree" && next.type !== "blob" && next.type !== "exec") throw new Error(`${path} goes through a ${next.type} (${name}), which the sandbox doesn't follow`);
      entry = next;
    }
    if (entry.type === "tree") return { dir: ((await tree(entry.hash)) ?? []).map(item => item.name) };
    const blob = await repository.readBlob(entry.hash);
    if (!blob) throw new Error(`Artifacts has no content for ${path}`);
    if (blob.size > maxFileBytes) throw new Error(`${path} is over ${maxFileBytes / 1024 / 1024} MiB`);
    return { file: new Uint8Array(await blob.arrayBuffer()) };
  };
};
const maxFileBytes = 4 * 1024 * 1024;

/**
 * The commit's manifest for `goals` and `workflowPath`: stored, being made in this isolate, or
 * made now; or why it can't be made with no Container (an npm import, the limits).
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
  /** The CI.image the run is in; none is the host's default. */
  readonly image?: string;
}): Promise<WorkflowManifest | PlanRefused> => {
  const key = JSON.stringify(["manifest-v3", options.image ?? "default", planSdkVersion, options.revision, options.workflowPath, options.goals, options.cwd, options.event ?? null]);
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
    const plan = await planInIsolate({ loader: options.loader, read: await artifactsFiles(repository, options.revision), workflowPath: options.workflowPath,
      goals: options.goals, cwd: options.cwd, ...(options.event ? { event: options.event } : {}), ...(options.image ? { image: options.image } : {}) });
    if (refused(plan)) {
      console.warn("[phase] manifest refused", { revision: options.revision, ms: Date.now() - started, reason: plan.refused });
      return plan;
    }
    const manifest = { ...plan, on: (plan.planned as { on?: WorkflowManifest["on"] }).on ?? {} };
    await options.store.setManifest(options.repo, key, manifest).catch(error => console.warn("[phase] manifest not stored", String(error)));
    console.info("[phase] manifest", { revision: options.revision, stored: false, ms: Date.now() - started, reads: plan.reads.length, ...plan.timings });
    return manifest;
  })();
  making.set(memo, made);
  // A failure or a miss is made again next time; a made manifest stays memoized for this isolate.
  made.then(value => { if (refused(value)) making.delete(memo); }, () => making.delete(memo));
  if (making.size > 64) making.delete(making.keys().next().value!);
  return made;
};
