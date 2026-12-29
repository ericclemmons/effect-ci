import type * as CIInternal from "@effect-ci/ci/internal";
import type { FailedCheck } from "@effect-ci/ci/internal";
import { planInIsolate, type IsolatePlan, type PlanRefused } from "./plan-isolate.ts";
import type { CommitEntry } from "./plan-files.ts";
import { runEventName, type RunEventSource } from "./deploy-credentials.ts";
import type { EventSpec } from "./plan-runtime.ts";
import { readEntries } from "./read-object.ts";
import { projectCliVersion } from "./standalone-program.ts";

/**
 * A commit's workflow manifest: what its `.agents/ci.ts` plans and handles, made with no Container
 * (plan-isolate.ts). A run's `project workflow` step makes one, and so does an event for the landed
 * default-branch head, to read which events it handles.
 *
 * Made every time, never kept: a plan may use the clock, or anything else no key would name, and a
 * wrong one skips checks.
 */
export interface WorkflowManifest extends IsolatePlan {
  /** Which event tags each exported workflow handles: its `CI.on({ … })` keys, or "all" (CI.workflow). */
  readonly on: Readonly<Record<string, ReadonlyArray<string> | "all">>;
  /** The queues the default workflow provides (`CI.mergeQueue`). */
  readonly queues: ReadonlyArray<CIInternal.MergeQueueSettings>;
  /** The branches it protects beside the default one: those of `CI.protect`, and of its queues. */
  readonly protects: ReadonlyArray<string>;
}

/** The event a run's plan is for: what runEnvironment gives a plan Container. */
export const planEvent = (run: RunEventSource & { readonly revision?: string; readonly queue?: { readonly base?: unknown } }): EventSpec | undefined => {
  const event = runEventName(run);
  if (!event) return undefined;
  if (run.event) return { ...event, payload: run.event.payload };
  if (run.schedule) return { ...event, payload: run.schedule };
  if (!run.queue) return event;
  return { ...event, payload: { merge_group: { base_ref: `refs/heads/${String(run.queue.base)}`, ...(event.ref ? { head_ref: event.ref } : {}),
    ...(run.revision ? { head_sha: run.revision } : {}) } } };
};

/** The pushed commit's files, read from its Artifacts repository. */
const artifactsFiles = async (repository: ArtifactsRepo, revision: string) => {
  const commit = await repository.readCommit(revision);
  if (!commit) throw new Error(`Artifacts has no commit ${revision}`);
  const trees = new Map<string, Promise<ReadonlyArray<{ name: string; type: string; hash: string }>>>();
  const tree = (hash: string) => {
    let entries = trees.get(hash);
    if (!entries) trees.set(hash, entries = readEntries(`tree ${hash.slice(0, 7)}`, hash, id => repository.readTree(id)));
    return entries;
  };
  const at = async (path: string): Promise<{ readonly type: string; readonly hash: string } | undefined> => {
    let entry = { type: "tree", hash: commit.treeHash };
    for (const name of path === "" ? [] : path.split("/")) {
      const names = entry.type === "tree" ? await tree(entry.hash) : [];
      const next = names.find(item => item.name === name);
      if (!next) return undefined;
      if (next.type !== "tree" && next.type !== "blob" && next.type !== "exec") throw new Error(`${path} goes through a ${next.type} (${name}), which the sandbox doesn't follow`);
      entry = next;
    }
    return entry;
  };
  return async (path: string): Promise<CommitEntry> => {
    const entry = await at(path);
    if (!entry) return { absent: true };
    if (entry.type === "tree") {
      return { dir: (await tree(entry.hash)).map(item => item.name) };
    }
    const blob = await repository.readBlob(entry.hash);
    if (!blob) throw new Error(`Artifacts has no content for ${path}`);
    if (blob.size > maxFileBytes) throw new Error(`${path} is over ${maxFileBytes / 1024 / 1024} MiB`);
    return { file: new Uint8Array(await blob.arrayBuffer()) };
  };
};
const maxFileBytes = 4 * 1024 * 1024;

/** The effect-ci the commit installs, from its package.json and lockfile. */
export const commitCliVersion = async (options: { readonly artifacts: Artifacts; readonly repo: string; readonly revision: string }): Promise<string | undefined> => {
  using repository = await options.artifacts.get(options.repo);
  const read = await artifactsFiles(repository, options.revision);
  const text = async (path: string) => { const found = await read(path); return "file" in found ? new TextDecoder().decode(found.file) : undefined; };
  const manifest = await text("package.json");
  if (!manifest?.includes('"effect-ci"')) return undefined;
  // A lockfile that is too large to read here is like none: package.json may still say.
  const locks = await Promise.all(["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock"].map(path => text(path).catch(() => undefined)));
  return projectCliVersion(manifest, locks.find(lock => lock !== undefined));
};

/** The commit's manifest for `goals` and `workflowPath`, or why it can't be made with no Container
 * (an npm import, a command, the limits). */
export const workflowManifest = async (options: {
  readonly loader: WorkerLoader;
  readonly artifacts: Artifacts;
  readonly repo: string;
  readonly revision: string;
  readonly workflowPath: string;
  readonly goals: ReadonlyArray<string>;
  readonly cwd: string;
  /** The run's event (planEvent): a CI.on workflow's plan is its handler's for this event. */
  readonly event?: EventSpec | undefined;
  /** The CI.image the run is in; none is the host's default. */
  readonly image?: string | undefined;
  /** The run's checks that failed, for what comes next. */
  readonly failed?: ReadonlyArray<FailedCheck> | undefined;
}): Promise<WorkflowManifest | PlanRefused> => {
  const started = Date.now();
  using repository = await options.artifacts.get(options.repo);
  const plan = await planInIsolate({ loader: options.loader, read: await artifactsFiles(repository, options.revision), workflowPath: options.workflowPath,
    goals: options.goals, cwd: options.cwd, ...(options.event ? { event: options.event } : {}), ...(options.image ? { image: options.image } : {}), ...(options.failed ? { failed: options.failed } : {}) });
  console.info("[phase] manifest", { revision: options.revision, ms: Date.now() - started,
    ...("refused" in plan ? { refused: plan.refused } : { reads: plan.reads.length, ...plan.timings }) });
  return "refused" in plan ? plan : { ...plan, on: (plan.planned as { on?: WorkflowManifest["on"] }).on ?? {},
    queues: (plan.planned as Partial<WorkflowManifest>).queues ?? [], protects: (plan.planned as Partial<WorkflowManifest>).protects ?? [] };
};
