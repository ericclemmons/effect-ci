import * as Supersede from "@effect-ci/ci/supersede";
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
  readonly changes: (from: string, to: string) => Promise<Supersede.CommitChanges>;
  readonly readsOf: (cwd: string, trace: unknown) => CheckReads | undefined;
}) => {
  const { store, repo, revision } = options;
  const keyed = (namespace: string, event: Event | undefined) => JSON.stringify([namespace, options.key(event)]);
  return {
    landingEvent: options.landingEvent,
    lookup: async (): Promise<ReadonlyArray<PlannedCheck> | undefined> => {
      const { reads, promote } = await options.namespaces;
      // The queue run that landed this exact commit planned it for this run's event too.
      if (promote)
        for (const entry of await store.plans(repo, keyed(promote, options.event)))
          if (entry.commit === revision) return entry.checks;
      for (const namespace of reads)
        for (const entry of await store.plans(repo, keyed(namespace, options.event)))
          if (Supersede.changedInput(entry.reads, await options.changes(entry.commit, revision)) === undefined) return entry.checks;
      return undefined;
    },
    save: async (checks: ReadonlyArray<PlannedCheck>, trace: string, cwd: string, landing?: ReadonlyArray<PlannedCheck>) => {
      const { own } = await options.namespaces;
      const reads = options.readsOf(cwd, JSON.parse(trace));
      if (!reads || !own) return;
      await store.addPlan(repo, keyed(own, options.event), { commit: revision, reads, checks });
      if (landing?.length && options.landingEvent !== undefined)
        await store.addPlan(repo, keyed(own, options.landingEvent), { commit: revision, reads, checks: landing });
    },
  };
};
