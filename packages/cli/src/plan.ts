import * as Graph from "effect/Graph"
import { type PlanNode, type WorkflowPlan } from "@effect-ci/ci"
import { WorkflowPlanError } from "@effect-ci/ci/internal"

type PlanEdge = "dependency" | "after" | "rollback" | "approved"

/** A step, or the approval a step asks for before it continues. */
type GraphNode =
  | { readonly kind: "step"; readonly id: string; readonly step: PlanNode }
  | { readonly kind: "approval"; readonly id: string; readonly title: string }

/** A step's approval node: its prerequisites point at the question, and only "approved" continues. */
const approvalId = (step: string) => `${step} approval`

/**
 * A derived view of the serializable plan, with prerequisites pointing to consumers.
 * Edge kinds preserve value, ordering, approval and recovery relationships. A
 * visualization graph includes rollback edges; it is not an execution schedule or
 * necessarily a DAG. Action IDs remain in node payloads; Graph indices are local to this view.
 */
const toPlanGraph = (plan: WorkflowPlan): Graph.DirectedGraph<GraphNode, PlanEdge> =>
  Graph.directed<GraphNode, PlanEdge>((graph) => {
    const indices = new Map<string, Graph.NodeIndex>()
    const add = (node: GraphNode) => {
      if (indices.has(node.id)) throw new WorkflowPlanError(`Duplicate workflow node: ${node.id}`)
      indices.set(node.id, Graph.addNode(graph, node))
    }
    for (const step of plan.nodes) {
      if (step.approval) add({ kind: "approval", id: approvalId(step.id), title: step.approval.title })
      add({ kind: "step", id: step.id, step })
    }

    const connect = (source: string, target: string, kind: PlanEdge): void => {
      const sourceIndex = indices.get(source)
      const targetIndex = indices.get(target)
      if (sourceIndex === undefined || targetIndex === undefined) {
        throw new WorkflowPlanError(`Unknown workflow node: ${sourceIndex === undefined ? source : target}`)
      }
      Graph.addEdge(graph, sourceIndex, targetIndex, kind)
    }
    for (const step of plan.nodes) {
      const entry = step.approval ? approvalId(step.id) : step.id
      for (const dependency of step.dependencies) connect(dependency, entry, "dependency")
      for (const predecessor of step.after) connect(predecessor, entry, "after")
      if (step.approval) connect(entry, step.id, "approved")
      if (step.rollbackFor) connect(step.rollbackFor, step.id, "rollback")
    }
  })

const nodeLabel = (node: GraphNode): string => {
  if (node.kind === "approval") return node.title
  const qualifiers = [
    node.step.optional ? "optional" : undefined,
    node.step.condition ? "conditional" : undefined,
  ].filter((value): value is string => value !== undefined)
  return qualifiers.length > 0 ? `${node.id} (${qualifiers.join(", ")})` : node.id
}

/** The plan graph as data: what `ci plan --format=json` adds beside the plan. */
export const planGraph = (plan: WorkflowPlan) => {
  const graph = toPlanGraph(plan)
  const ids = new Map([...Graph.entries(Graph.nodes(graph))].map(([index, node]) => [index, node.id]))
  const nodes = [...Graph.values(Graph.nodes(graph))].map((node) => ({ id: node.id, kind: node.kind, label: nodeLabel(node) }))
  const edges = [...Graph.values(Graph.edges(graph))].map((edge) => ({
    from: ids.get(edge.source)!,
    to: ids.get(edge.target)!,
    kind: edge.data,
  }))
  return { nodes, edges }
}

/** Export the same plan graph to Graphviz-compatible tools. Approvals are diamonds. */
export const formatPlanDot = (plan: WorkflowPlan): string =>
  Graph.toGraphViz(toPlanGraph(plan), {
    graphName: plan.workflowId,
    nodeLabel: (node) => node.kind === "approval" ? `⏸ ${node.title}` : nodeLabel(node),
    edgeLabel: (kind) => kind,
  })

/** Render the inspectable dependency graph without coupling it to a CI provider UI. */
export const formatPlanMermaid = (plan: WorkflowPlan): string => {
  const graph = toPlanGraph(plan)
  const ids = new Map<Graph.NodeIndex, string>()
  const used = new Set<string>()
  const lines = ["flowchart LR"]

  for (const [index, node] of Graph.entries(Graph.nodes(graph))) {
    let id = `${node.kind === "approval" ? "approval" : "step"}_${node.id.replace(/ approval$/, "").replaceAll(/[^a-zA-Z0-9_]/g, "_")}`
    while (used.has(id)) id += `_${index}`
    used.add(id)
    ids.set(index, id)
    const label = JSON.stringify(nodeLabel(node))
    lines.push(node.kind === "approval" ? `  ${id}{${label}}` : `  ${id}[${label}]`)
  }

  // Effect's Mermaid exporter has no per-edge style option. Keep the plan's
  // ordering, approval and rollback arrows distinct while reading all structure from Graph.
  for (const edge of Graph.values(Graph.edges(graph))) {
    const arrow = edge.data === "dependency" ? "-->"
      : edge.data === "after" ? "-.->"
      : edge.data === "approved" ? "-- approved -->"
      : "-. rollback .->"
    lines.push(`  ${ids.get(edge.source)!} ${arrow} ${ids.get(edge.target)!}`)
  }

  return lines.join("\n")
}
