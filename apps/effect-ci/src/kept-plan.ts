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
  /** The project's own image (`CI.image`) that run was in: what `ci.ts` calls it, its Dockerfile, and its content's name. */
  readonly image?: { readonly image: string; readonly path: string; readonly name: string };
  readonly plan: RunPlan;
  readonly checks: ReadonlyArray<AskedCommand>;
}

/** The reuse question (branch-supersede.ts `reusedResult`), with what the command wrote on stderr. */
export type Ask = (check: AskedCommand) => Promise<{ readonly stderr: string } | undefined>;

/** One commit's reuse questions. */
export interface Question { readonly ask: Ask; readonly changes: (from: string) => Promise<CommitChanges> }
/** A commit that landed on the default branch, and that branch's coordinator. */
export interface Landing { readonly commit: string; readonly coordinator: { push(commit: string): Promise<unknown> } }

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

/** Whether this commit is planned the same (`same`), and which of `checks` no earlier pass answers. The kept run
 * answers for the commit when it is and there are none; otherwise, or when undefined, a run decides.
 * A landing joins the list of what the branch ran before anything is asked, as a run's commit does: a pass taken for
 * it then has a place there, and only what lands later counts as since. A list that can't take it means a run. */
export const askKept = async (kept: KeptPlan, asking: Promise<Question | undefined>, landing?: Landing, checks = kept.checks) => {
  const [question] = await Promise.all([asking, landing?.coordinator.push(landing.commit)]);
  if (!question) return undefined;
  const [same, ...passed] = await Promise.all([samePlan(kept, question.ask, question.changes), ...checks.map(async check => !!await question.ask(check))]);
  return { same, mustRun: checks.filter((_, index) => !passed[index]) };
};
/** Whether the kept run answers for this commit. */
export const answers = async (kept: KeptPlan, asking: Promise<Question | undefined>, landing?: Landing): Promise<boolean> => {
  const told = await askKept(kept, asking, landing);
  return !!told?.same && !told.mustRun.length;
};
