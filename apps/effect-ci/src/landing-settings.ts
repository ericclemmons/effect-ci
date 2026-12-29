// How a repository's branches move: which have a merge queue, and which are protected (`CI.mergeQueue`, `CI.protect`).
import type * as CIInternal from "@effect-ci/ci/internal";
import type { QueuesRead } from "./host-object.ts";
import type { WorkflowManifest } from "./plan-manifest.ts";
import type { PlanRefused } from "./plan-isolate.ts";

export interface LandingSettings {
  readonly queues: ReadonlyArray<CIInternal.MergeQueueSettings>;
  /** Beside the default branch, which always is. */
  readonly protects: ReadonlyArray<string>;
  /** Why the default branch's `ci.ts` couldn't be read, and never could before. */
  readonly unread?: string;
}

/** What the `ci.ts` the default branch is at provides, and no other commit's. A repository's first commit goes by its own. While that one
 * can't be read, what was read last counts; where none ever was, the default branch has a queue, and a push hears it (`unread`). */
export const landingSettings = async (from: {
  readonly kept: () => Promise<{ readonly landed?: string; readonly read?: QueuesRead }>;
  /** The commit the default branch is at. */
  readonly head: () => Promise<string | undefined>;
  readonly plan: (commit: string) => Promise<WorkflowManifest | PlanRefused>;
  readonly keep: (read: QueuesRead) => Promise<void>;
}, pushed?: string): Promise<LandingSettings> => {
  const { landed, read } = await from.kept();
  const unread = (why: string): LandingSettings => read ?? { queues: [{}], protects: [], unread: why };
  try {
    const at = landed ?? await from.head(), commit = at ?? pushed;
    if (read && read.commit === commit) return read;
    if (!commit) return { queues: [], protects: [] };
    const manifest = await from.plan(commit);
    if ("refused" in manifest) return unread(manifest.refused);
    const { queues, protects, on } = manifest;
    if (at) await from.keep({ commit, queues, protects, ...(!queues.length && Array.isArray(on.default) && on.default.includes("MergeQueue") ? { unused: true as const } : {}) });
    return { queues, protects };
  } catch (error) {
    console.warn("[landing settings] not read", String(error));
    return unread(error instanceof Error ? error.message : String(error));
  }
};
