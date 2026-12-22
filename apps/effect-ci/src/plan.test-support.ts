interface Step { readonly id: string; readonly after?: ReadonlyArray<string>; readonly condition?: unknown }
/** What the planner answers for a workflow whose steps each run by themselves, after those in `after`. This event skips
 * every step that has a condition. */
export const plannedSteps = <Node extends Step>(nodes: ReadonlyArray<Node>) => {
  const runs = nodes.filter(node => !node.condition).map(node => node.id);
  const before = (id: string): ReadonlyArray<string> => (nodes.find(node => node.id === id)?.after ?? []).flatMap(each => runs.includes(each) ? [each] : before(each));
  return { plan: { nodes, next: { asked: nodes.map(node => node.id), passes: true, checks: runs.map(id => ({ id, after: before(id), runs: [id] })) } } };
};
