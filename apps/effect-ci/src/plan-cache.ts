import type { CheckReads } from "@effect-ci/cloudflare";
import type { PlanEntry } from "./host-object.ts";
import type { ReuseNamespaces } from "./check-receipts.ts";
import type { PlannedCheck } from "./standalone-program.ts";

/**
 * Container plans this host made for a repository (a project the plan sandbox refuses; the rest have
 * manifests, plan-manifest.ts), keyed by everything outside the checkout that shapes one (`key`, the
 * event among them) and by namespace (reuseNamespaces): a plan's trace comes from the run's own
 * Container, so a run reuses only its own branch's plans and the default branch's. An entry counts
 * for a commit that changed none of what the plan read. A merge-queue candidate's ref names its
 * commit, so its Container plan is never reused.
 */
export const planCacheOf = <Event>(options: {
  readonly store: {
    readonly plans: (repo: string, key: string) => Promise<ReadonlyArray<PlanEntry>>;
    readonly addPlan: (repo: string, key: string, entry: PlanEntry) => Promise<void>;
  };
  readonly repo: string;
  readonly revision: string;
  readonly key: (event: Event | undefined) => string;
  readonly event?: Event;
  readonly namespaces: Promise<ReuseNamespaces>;
  /** The first read two commits disagree on (`artifactsReadsChanged`), or undefined. */
  readonly changed: (reads: CheckReads, from: string, to: string) => Promise<string | undefined>;
  readonly readsOf: (cwd: string, trace: unknown) => CheckReads | undefined;
}) => {
  const { store, repo, revision } = options;
  let looked: Promise<ReadonlyArray<PlannedCheck> | undefined> | undefined;
  const keyed = (namespace: string, event: Event | undefined) => JSON.stringify([namespace, options.key(event)]);
  return {
    /** Started once, at the run's start: entries are compared at once, the first in order wins. */
    lookup: (): Promise<ReadonlyArray<PlannedCheck> | undefined> => looked ??= (async () => {
      const { reads } = await options.namespaces;
      const entries = (await Promise.all(reads.map(namespace => store.plans(repo, keyed(namespace, options.event))))).flat();
      const unchanged = await Promise.all(entries.map(entry =>
        options.changed(entry.reads, entry.commit, revision).then(path => path === undefined, () => false)));
      return entries.find((_, index) => unchanged[index])?.checks;
    })(),
    save: async (checks: ReadonlyArray<PlannedCheck>, trace: string, cwd: string) => {
      const [reads, { own }] = [options.readsOf(cwd, JSON.parse(trace)), await options.namespaces];
      if (reads && own) await store.addPlan(repo, keyed(own, options.event), { commit: revision, reads, checks });
    },
  };
};
