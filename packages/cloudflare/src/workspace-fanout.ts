import type * as CI from "@effect-ci-testbed/ci"

/** Actions whose workspace is snapshotted when committed: more than one action
 * consumes it. A sole consumer continues in the live container; a second one
 * may run while the first holds that container, or after it changed the tree,
 * so it forks from this snapshot. */
export const workspaceFanout = (plan: CI.WorkflowPlan): ReadonlyArray<string> => {
  const consumers = new Map<string, number>()
  for (const node of plan.nodes)
    for (const dependency of node.dependencies) consumers.set(dependency, (consumers.get(dependency) ?? 0) + 1)
  return plan.nodes.filter(node => (consumers.get(node.id) ?? 0) > 1).map(node => node.id)
}
