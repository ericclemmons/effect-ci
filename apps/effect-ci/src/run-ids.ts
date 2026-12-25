import { sharedDigest } from "@effect-ci/cloudflare/shared-key";

/** A run's id: a readable start, then a hash of what kind of run it is and exactly whose. Finding a
 * run by its id is how the host reuses it, so no other repository, commit or kind may have the same
 * one. The start is only for people: `my.app` and `my-app` look alike in it. At most 90 characters,
 * which leaves room for a retry's suffix (Workflows take 100). */
export const hostRunId = (kind: string, repo: string, ...values: ReadonlyArray<string>): string =>
  [kind, repo.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 16), ...values.slice(0, 1).map(value => value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 13)),
    sharedDigest(`run ${kind}`, repo, ...values).slice(0, 40)].join("-");

/** Same commit, same run: redelivered events and pushes to several branches
 * reuse one Workflow instance. */
export const artifactsRunId = (repo: string, revision: string): string => hostRunId("artifacts", repo, revision);

/** A commit's MergeQueue run for the branch it is to land on: another branch's checks may differ. Its own, never one of its push runs. Steps can depend on the
 * event, so a feature branch's Push run never stands in for it: only checks that didn't use the event do (`pushedRuns`). */
export const queueRunId = (repo: string, branch: string, revision: string): string => hostRunId("artifacts-queue", repo, revision, branch);

/** The id of `branch`'s own run of a commit the queue landed: not the queue run's. */
export const landedRunId = (repo: string, branch: string, revision: string) => hostRunId("artifacts-landed", repo, revision, branch);
