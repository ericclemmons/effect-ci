import * as Cron from "effect/Cron";
import * as Result from "effect/Result";
import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci/github-cloudflare";
import { artifactsCheckoutRepository } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";
import { MissingObject, readEntries, readObject } from "./read-object.ts";
import { hostRunId, refusedByBudget, type ArtifactsEnvironment, type RunIndex } from "./artifacts-push.ts";

// A repository's `.agents/ci.ts` may `export const schedule = "0 3 * * *"`. On a
// push that moves the default branch, the host reads that file as text (never
// importing it) and arms one alarm per repository. When it fires, the host runs
// the default branch's head as a Schedule event, like a push run.

/** The literal five-field UTC cron that `source` exports as `schedule`, if any. */
export const scheduleExport = (source: string): string | undefined => {
  const [, cron] = source.match(/^export\s+const\s+schedule\s*(?::\s*string\s*)?=\s*(["'`])([^"'`\n]*)\1\s*;?\s*$/m)?.slice(1) ?? [];
  if (cron === undefined || cron.trim().split(/\s+/).length !== 5) return undefined;
  return Result.isSuccess(Cron.parse(cron.trim(), "UTC")) ? cron.trim() : undefined;
};

/** The first tick of `cron` strictly after `now`, in Unix milliseconds. */
export const nextTick = (cron: string, now: number): number =>
  Cron.next(Cron.parseUnsafe(cron, "UTC"), new Date(now)).getTime();

type Reader = Pick<ArtifactsRepo, "readCommit" | "readTree" | "readBlob">;

/** `<root>/.agents/ci.ts` at `revision`, or undefined when there is none. Bounded to 256 KiB.
 * Throws MissingObject when Artifacts lacks part of the way there. */
export const readWorkflowSource = async (repo: Reader, revision: string, root: string): Promise<string | undefined> => {
  const commit = await readObject(`commit ${revision.slice(0, 7)}`, () => repo.readCommit(revision));
  const entries = (hash: string) => readEntries("a folder on the way to .agents/ci.ts", hash, tree => repo.readTree(tree));
  let tree = commit.treeHash;
  const path = [...root.split("/").filter(part => part && part !== "."), ".agents"];
  for (const name of path) {
    const entry = (await entries(tree)).find(item => item.name === name && item.type === "tree");
    if (!entry) return undefined;
    tree = entry.hash;
  }
  const file = (await entries(tree)).find(item => item.name === "ci.ts" && (item.type === "blob" || item.type === "exec"));
  const blob = file && await readObject(".agents/ci.ts", () => repo.readBlob(file.hash));
  if (!blob || blob.size > 256 * 1024) return undefined;
  return new TextDecoder().decode(await blob.arrayBuffer());
};

export interface ScheduleState { readonly repo: string; readonly cron: string }

/** Starts the scheduled run of `repo`'s default branch head. Returns its instance ID, or why it did not start.
 * Only a head the host landed (`landed`): a raw push the gate hasn't taken back yet never runs as the branch. */
export const startScheduledRun = async (
  environment: ArtifactsEnvironment,
  workflow: Workflow<WorkflowParameters>,
  state: ScheduleState,
  scheduledTime: number,
  landed: (repo: string, branch: string, revision: string) => Promise<boolean>,
  index?: Pick<RunIndex, "budgetNotice">,
): Promise<{ readonly instanceId: string } | { readonly skipped: string }> => {
  const { refused } = await refusedByBudget(index);
  if (refused) return { skipped: refused };
  if (!environment.ARTIFACTS) return { skipped: "no Artifacts binding" };
  using artifacts = await environment.ARTIFACTS.get(state.repo);
  const { remote, defaultBranch } = await artifacts.info();
  if (!artifactsCheckoutRepository(remote)) return { skipped: "unsupported remote" };
  const ref = `refs/heads/${defaultBranch}`;
  const [head] = await artifacts.log({ ref: defaultBranch, limit: 1 }).catch(() => []);
  if (!head) return { skipped: "no default branch" };
  if (!await landed(state.repo, defaultBranch, head.hash)) return { skipped: `${defaultBranch} is at ${head.hash.slice(0, 7)}, which the host did not land` };
  const params: RemoteWorkflowParameters = {
    trigger: "remote", repository: remote, ref, revision: head.hash, schedule: { cron: state.cron, scheduledTime },
  };
  // One run per tick, even when an alarm is retried.
  const id = hostRunId("schedule", state.repo, String(scheduledTime));
  try {
    await workflow.create({ id, params });
  } catch (error) {
    try { await workflow.get(id); } catch { throw error; }
  }
  return { instanceId: id };
};

/** After a push to `repo`'s default branch: arm or disarm the repository's schedule from its `.agents/ci.ts`. */
/** The repository's alarm (its default branch's `Branch` Object): arms the next tick of `cron`, or disarms when it is undefined. */
export interface ScheduleAlarm { set(repo: string, cron: string | undefined): Promise<number | undefined> }

export const armRepositorySchedule = async (
  environment: ArtifactsEnvironment,
  alarm: (repo: string, defaultBranch: string) => ScheduleAlarm,
  push: { readonly repo: string; readonly ref: string; readonly after: string },
): Promise<{ readonly cron?: string; readonly next?: number } | { readonly skipped: string }> => {
  if (!environment.ARTIFACTS) return { skipped: "no Artifacts binding" };
  using artifacts = await environment.ARTIFACTS.get(push.repo);
  const { defaultBranch } = await artifacts.info();
  if (push.ref !== `refs/heads/${defaultBranch}`) return { skipped: "not the default branch" };
  let source: string | undefined;
  try { source = await readWorkflowSource(artifacts, push.after, environment.EFFECT_CI_PROJECT_ROOT ?? "."); }
  // Not read is not gone: the schedule stays as it was.
  catch (error) { if (error instanceof MissingObject) return { skipped: `the host couldn't read ${error.what}: the schedule stays as it was` }; throw error; }
  const cron = source === undefined ? undefined : scheduleExport(source);
  const next = await alarm(push.repo, defaultBranch).set(push.repo, cron);
  return { ...(cron ? { cron } : {}), ...(next ? { next } : {}) };
};
