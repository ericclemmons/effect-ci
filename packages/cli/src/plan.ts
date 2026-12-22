import * as Graph from "effect/Graph"
import { type PlanApproval, type PlanNode, type WorkflowPlan } from "@effect-ci/ci"
import { planSegments, WorkflowPlanError } from "@effect-ci/ci/internal"

type PlanEdge = "dependency" | "after" | "rollback" | "approved"

/** A part of a step from `planSegments`: work, or an approval the step waits for. */
type GraphNode =
  | { readonly kind: "step"; readonly id: string; readonly label: string; readonly step: PlanNode }
  | { readonly kind: "approval"; readonly id: string; readonly title: string; readonly status: PlanApproval["status"] }

/**
 * A derived view of the serializable plan, with prerequisites pointing to consumers.
 * Every approval splits its step (see `planSegments`): prerequisites point at the
 * step's first part, and whatever depends on the step follows its last part.
 * Edge kinds preserve value, ordering, approval and recovery relationships. A
 * visualization graph includes rollback edges; it is not an execution schedule or
 * necessarily a DAG. Action IDs remain in node payloads; Graph indices are local to this view.
 */
const toPlanGraph = (plan: WorkflowPlan): Graph.DirectedGraph<GraphNode, PlanEdge> =>
  Graph.directed<GraphNode, PlanEdge>((graph) => {
    const indices = new Map<string, Graph.NodeIndex>()
    const first = new Map<string, string>()
    const last = new Map<string, { readonly id: string; readonly approval: boolean }>()
    const add = (node: GraphNode) => {
      if (indices.has(node.id)) throw new WorkflowPlanError({ message: `Duplicate workflow node: ${node.id}` })
      indices.set(node.id, Graph.addNode(graph, node))
    }
    const connect = (source: string, target: string, kind: PlanEdge): void => {
      const sourceIndex = indices.get(source)
      const targetIndex = indices.get(target)
      if (sourceIndex === undefined || targetIndex === undefined) {
        throw new WorkflowPlanError({ message: `Unknown workflow node: ${sourceIndex === undefined ? source : target}` })
      }
      Graph.addEdge(graph, sourceIndex, targetIndex, kind)
    }

    for (const step of plan.nodes) {
      const segments = planSegments(step)
      for (const segment of segments) {
        add(segment.kind === "approval"
          ? { kind: "approval", id: segment.id, title: segment.approval.title, status: segment.approval.status }
          : { kind: "step", id: segment.id, label: segment.label, step })
      }
      const tail = segments.at(-1)!
      first.set(step.id, segments[0]!.id)
      last.set(step.id, { id: tail.id, approval: tail.kind === "approval" })
    }

    // What follows an approval continues only if it is approved.
    const follow = (source: string, target: string, kind: PlanEdge): void => {
      const tail = last.get(source)
      if (!tail) throw new WorkflowPlanError({ message: `Unknown workflow node: ${source}` })
      connect(tail.id, target, tail.approval ? "approved" : kind)
    }
    for (const step of plan.nodes) {
      const entry = first.get(step.id)!
      for (const dependency of step.dependencies) follow(dependency, entry, "dependency")
      for (const predecessor of step.after) follow(predecessor, entry, "after")
      if (step.rollbackFor) connect(last.get(step.rollbackFor)?.id ?? step.rollbackFor, entry, "rollback")
      const segments = planSegments(step)
      segments.slice(1).forEach((segment, index) => {
        connect(segments[index]!.id, segment.id, segments[index]!.kind === "approval" ? "approved" : "dependency")
      })
    }
  })

const nodeLabel = (node: GraphNode): string => {
  if (node.kind === "approval") return node.status === "reused" ? `${node.title} ⚡ previously approved` : node.title
  const qualifiers = [
    node.step.optional ? "optional" : undefined,
    node.step.condition ? "conditional" : undefined,
  ].filter((value): value is string => value !== undefined)
  return qualifiers.length > 0 ? `${node.label} (${qualifiers.join(", ")})` : node.label
}

/** The plan graph as data: what `ci plan --format=json` adds beside the plan. */
export const planGraph = (plan: WorkflowPlan) => {
  const graph = toPlanGraph(plan)
  const ids = new Map([...Graph.entries(Graph.nodes(graph))].map(([index, node]) => [index, node.id]))
  const nodes = [...Graph.values(Graph.nodes(graph))].map((node) => ({
    id: node.id,
    kind: node.kind,
    label: nodeLabel(node),
    ...(node.kind === "approval" ? { status: node.status } : {}),
  }))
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
    nodeLabel: (node) => node.kind === "approval" ? `⏸ ${nodeLabel(node)}` : nodeLabel(node),
    edgeLabel: (kind) => kind,
  })

/** Render the inspectable dependency graph without coupling it to a CI provider UI. */
export const formatPlanMermaid = (plan: WorkflowPlan): string => {
  const graph = toPlanGraph(plan)
  const ids = new Map<Graph.NodeIndex, string>()
  const used = new Set<string>()
  const lines = ["flowchart LR"]

  for (const [index, node] of Graph.entries(Graph.nodes(graph))) {
    let id = `${node.kind === "approval" ? "approval" : "step"}_${node.id.replace(/ approval( \d+)?$/, "$1").replaceAll(/[^a-zA-Z0-9_]/g, "_")}`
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
