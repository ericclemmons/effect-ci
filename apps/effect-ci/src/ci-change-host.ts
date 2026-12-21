// The host's side of the CI-change gate (ci-change.ts): reads the commits from Artifacts
// and the base's plan from its run.
import * as Cloudflare from "@effect-ci/cloudflare";
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import { artifactsRunId, landedRunId } from "./artifacts-push.ts";
import { readWorkflowSource } from "./repository-schedule.ts";
import { ciDefinitionPaths, planDiff, type CiChange } from "./ci-change.ts";

const zero = "0".repeat(40);

/** The project checks a finished run planned: its output is the run's plan. */
const plannedChecks = async (workflow: Workflow<WorkflowParameters>, ids: ReadonlyArray<string>) => {
  for (const id of ids) {
    try {
      const status = await (await workflow.get(id)).status();
      const output = status.output as { readonly nodes?: ReadonlyArray<{ readonly id: string; readonly kind?: string }> } | undefined;
      if (status.status === "complete" && output?.nodes) return output.nodes.filter(node => node.kind !== "approval").map(node => node.id);
    } catch { /* no such run */ }
  }
  return undefined;
};

/**
 * The host's side: for a merge-queue run, what the commit changed in the CI definition
 * since the commit it is checked on (`onto`), and the plan diff against that commit's
 * run. Undefined when it changed none of it, or when there is no base to weaken (the
 * branch's first commit).
 */
export const hostCiChange = (dependencies: {
  readonly artifacts: Artifacts;
  readonly workflow: Workflow<WorkflowParameters>;
  readonly repo: string;
  readonly root: string;
  readonly revision: string;
  readonly queue: { readonly base: string; readonly onto?: string; readonly pushedBy?: string };
}) => async (checks: ReadonlyArray<string> | undefined): Promise<CiChange | undefined> => {
  const { artifacts, workflow, repo, root, revision, queue } = dependencies;
  const pushedBy = queue.pushedBy ? { pushedBy: queue.pushedBy } : {};
  if (queue.onto === zero) return undefined;
  // Without the base commit nothing proves CI is unchanged: ask.
  if (!queue.onto) return { base: queue.base, paths: ["(unknown: no base commit to compare)"], ...pushedBy };
  const changes = await Cloudflare.artifactsChanges(artifacts, repo)(queue.onto, revision);
  using repository = await artifacts.get(repo);
  const inferred = !(await readWorkflowSource(repository, revision, root))?.trim();
  const paths = ciDefinitionPaths([...changes.files].sort(), root, inferred);
  if (!paths.length) return undefined;
  const base = await plannedChecks(workflow, [landedRunId(repo, queue.base, queue.onto), artifactsRunId(repo, queue.onto)]);
  return { base: queue.base, paths, ...(base && checks ? planDiff(base, checks) : {}), ...pushedBy };
};
