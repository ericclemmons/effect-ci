import type { CheckReads } from "@effect-ci/cloudflare";
import type { PlanEntry } from "./check-receipts-store.ts";
import type { ReuseNamespaces } from "./check-receipts.ts";
import type { PlannedCheck } from "./standalone-program.ts";

/**
 * Plans this host made for a repository, keyed by everything outside the checkout that shapes one
 * (`key`, the event among them) and by namespace (reuseNamespaces): a plan's trace comes from the
 * run's own Container, so a run reuses only its own branch's plans and the default branch's. An
 * entry counts for a commit that changed none of what the plan read.
 *
 * A merge-queue run also keeps the checks its plan gives the default branch's event
 * (`landingEvent`, a push to it): the plan lists every step with its `CI.when` condition, so one
 * plan serves both. The default branch's run of the commit that queue run landed (`promote`)
 * reuses those, for that exact commit: landing it plans nothing and starts no Container.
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
  /** A merge-queue run's: the event its commit's run on the default branch will have. */
  readonly landingEvent?: Event;
  readonly namespaces: Promise<ReuseNamespaces & { readonly promote?: string }>;
  /** The first read two commits disagree on (`artifactsReadsChanged`), or undefined. */
  readonly changed: (reads: CheckReads, from: string, to: string) => Promise<string | undefined>;
  readonly readsOf: (cwd: string, trace: unknown) => CheckReads | undefined;
}) => {
  const { store, repo, revision } = options;
  const saveReads = async (checks: ReadonlyArray<PlannedCheck>, reads: CheckReads, landing?: ReadonlyArray<PlannedCheck>) => {
    const { own } = await options.namespaces;
    if (!own) return;
    await store.addPlan(repo, keyed(own, options.event), { commit: revision, reads, checks });
    if (landing?.length && options.landingEvent !== undefined)
      await store.addPlan(repo, keyed(own, options.landingEvent), { commit: revision, reads, checks: landing });
  };
  let looked: Promise<ReadonlyArray<PlannedCheck> | undefined> | undefined;
  const keyed = (namespace: string, event: Event | undefined) => JSON.stringify([namespace, options.key(event)]);
  return {
    landingEvent: options.landingEvent,
    /** Started once, at the run's start: entries are compared at once, the first in order wins. */
    lookup: (): Promise<ReadonlyArray<PlannedCheck> | undefined> => looked ??= (async () => {
      const { reads, promote } = await options.namespaces;
      // The queue run that landed this exact commit planned it for this run's event too.
      if (promote)
        for (const entry of await store.plans(repo, keyed(promote, options.event)))
          if (entry.commit === revision) return entry.checks;
      const entries = (await Promise.all(reads.map(namespace => store.plans(repo, keyed(namespace, options.event))))).flat();
      const unchanged = await Promise.all(entries.map(entry =>
        options.changed(entry.reads, entry.commit, revision).then(path => path === undefined, () => false)));
      return entries.find((_, index) => unchanged[index])?.checks;
    })(),
    save: async (checks: ReadonlyArray<PlannedCheck>, trace: string, cwd: string, landing?: ReadonlyArray<PlannedCheck>) => {
      const reads = options.readsOf(cwd, JSON.parse(trace));
      if (reads) await saveReads(checks, reads, landing);
    },
    /** A plan made with no Container (plan-isolate.ts): its reads are the files it loaded. */
    saveReads: (checks: ReadonlyArray<PlannedCheck>, reads: CheckReads, landing?: ReadonlyArray<PlannedCheck>) => saveReads(checks, reads, landing),
  };
};
