import * as Supersede from "@effect-ci/ci/supersede";
import type { CommitChanges } from "@effect-ci/ci/supersede";
import type { AskedCommand, RunPlan } from "./standalone-program.ts";

/**
 * A push is answered with no run when the branch's last green run planned the same checks and every one of
 * them would be reused. The host keeps how that run was planned and each question it asked. It never keeps
 * "these files are green": every check gets the reuse question a run asks, and any doubt starts a run.
 */
export interface KeptPlan {
  /** The green run, and its commit. */
  readonly run: string;
  readonly commit: string;
  /** The project's folder: a host set to another one plans other checks. */
  readonly root: string;
  readonly plan: RunPlan;
  readonly checks: ReadonlyArray<AskedCommand>;
}

/** The reuse question (branch-supersede.ts `reusedResult`), with what the command wrote on stderr. */
export type Ask = (check: AskedCommand) => Promise<{ readonly stderr: string } | undefined>;

const digest = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
  .map(byte => byte.toString(16).padStart(2, "0")).join("");

/** One check's question, as a push hands its "no" to the run it starts. */
export const askedKey = ({ stepId, command, cwd, secrets }: AskedCommand) => digest(JSON.stringify([stepId, command, cwd, secrets]));

/** Whether another commit is planned the same: nothing the plan read differs. A plan's own clock and `Math.random` don't count. */
export const samePlan = async (kept: KeptPlan, ask: Ask, changes: (from: string) => Promise<CommitChanges>): Promise<boolean> => {
  const { plan } = kept;
  if ("text" in plan) return !!(await ask(plan.asked))?.stderr.includes(`planned ${await digest(plan.text)}`);
  const named = (paths: ReadonlyArray<string>) => Object.fromEntries(paths.map(path => [path, null]));
  return Supersede.changedInput({ files: named(plan.reads), dirs: named(plan.dirs) }, await changes(kept.commit)) === undefined;
};

/** Nothing differs between the two commits but the commits themselves. */
export const onlyCommitId = ({ unknown, files, dirs }: CommitChanges): boolean => !unknown && !files.size && !dirs.size;

/** Whether the kept run answers for this commit; otherwise a run decides. */
export const answers = async (kept: KeptPlan, ask: Ask, changes: (from: string) => Promise<CommitChanges>): Promise<boolean> =>
  (await Promise.all([samePlan(kept, ask, changes), ...kept.checks.map(async check => !!await ask(check))])).every(Boolean);
