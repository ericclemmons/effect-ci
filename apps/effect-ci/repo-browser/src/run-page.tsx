import { Badge, Text } from "@cloudflare/kumo";
import { useEffect, useState } from "react";
import { Mermaid } from "./diagram";
import { supersededBy } from "../../src/superseded";

// /runs/<id> in a browser: the run's status, its checks, and its graph.
// The host answers the same URL with the run's JSON for `accept: application/json`.

interface RunNode {
  readonly id: string;
  readonly status?: string;
  readonly dependencies?: ReadonlyArray<string>;
  readonly optional?: boolean;
  readonly replacedBy?: { readonly commit: string; readonly run: string };
  readonly reused?: { readonly commit: string; readonly why?: string };
}
interface Run {
  readonly status: string;
  readonly error?: { readonly message?: string } | null;
  readonly output?: { readonly nodes?: ReadonlyArray<RunNode> } | null;
}

const badge = (status: string | undefined) =>
  status === "complete" ? { variant: "success", label: "Passed" } as const
  : status === "errored" || status === "failed" || status === "terminated" ? { variant: "error", label: "Failed" } as const
  : status === "skipped" ? { variant: "neutral", label: "Skipped" } as const
  : status === "replaced" ? { variant: "neutral", label: "Replaced" } as const
  : status === "superseded" ? { variant: "neutral", label: "Superseded" } as const
  : status === "waiting" ? { variant: "warning", label: "Waiting" } as const
  : { variant: "info", label: "Running" } as const;

const classes: Record<string, string> = {
  complete: "passed", skipped: "skipped", errored: "failed", failed: "failed", terminated: "failed", waiting: "waiting",
};

/** The run's checks as a Mermaid flowchart, colored by status. */
export const runGraph = (nodes: ReadonlyArray<RunNode>) => {
  const ids = new Map(nodes.map((node, index) => [node.id, `n${index}`]));
  const label = (text: string) => text.replace(/"/g, "#quot;");
  return [
    "flowchart LR",
    ...nodes.map(node => `  ${ids.get(node.id)}["${label(node.id)}"]:::${classes[node.status ?? ""] ?? "running"}`),
    ...nodes.flatMap(node => (node.dependencies ?? []).flatMap(dependency =>
      ids.has(dependency) ? [`  ${ids.get(dependency)} --> ${ids.get(node.id)}`] : [])),
    "  classDef passed fill:#dcfce7,stroke:#16a34a,color:#14532d",
    "  classDef failed fill:#fee2e2,stroke:#dc2626,color:#7f1d1d",
    "  classDef running fill:#dbeafe,stroke:#2563eb,color:#1e3a8a",
    "  classDef waiting fill:#fef3c7,stroke:#d97706,color:#78350f",
    "  classDef skipped fill:#f4f4f5,stroke:#a1a1aa,color:#3f3f46",
  ].join("\n");
};

export function RunPage({ id }: { id: string }) {
  const [run, setRun] = useState<Run | { failed: string }>();
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const response = await fetch(`/runs/${encodeURIComponent(id)}`, { headers: { accept: "application/json" } }).catch(() => undefined);
      if (!current) return;
      if (!response?.ok) {
        setRun({ failed: response ? `${response.status} ${await response.text()}` : "The host did not answer" });
        return;
      }
      const next = (await response.json()) as Run;
      setRun(next);
      if (!["complete", "errored", "terminated"].includes(next.status)) timer = setTimeout(load, 5_000);
    };
    void load();
    return () => { current = false; clearTimeout(timer); };
  }, [id]);
  // The graph keeps checkout: every check starts from it, so without it a run has no edges.
  const graphNodes = run && "status" in run ? (run.output?.nodes ?? []) : [];
  const nodes = graphNodes.filter(node => node.id !== "checkout");
  // A finished run passes only when every required check passed or was skipped, as /api/checks reads it.
  const runStatus = run && "status" in run && run.status === "complete"
    && nodes.some(node => !node.optional && badge(node.status).label === "Failed") ? "failed" : run && "status" in run && run.status === "complete" && nodes.some(node => node.replacedBy) ? "replaced" : run && "status" in run ? run.status === "errored" && supersededBy(run.error?.message) ? "superseded" : run.status : undefined;
  return (
    <div className="grid gap-4 rounded-lg border border-kumo-hairline bg-kumo-base p-4">
      <span className="flex flex-wrap items-center gap-2">
        <Text bold>Run</Text>
        <span className="font-mono text-xs text-kumo-subtle">{id}</span>
        {runStatus && <Badge variant={badge(runStatus).variant}>{badge(runStatus).label}</Badge>}
      </span>
      {!run && <Text variant="secondary">Loading…</Text>}
      {run && "failed" in run && <Text variant="secondary">{run.failed}</Text>}
      {run && "status" in run && run.error?.message && (
        <pre className="m-0 rounded bg-kumo-tint p-3 text-xs whitespace-pre-wrap">{run.error.message}</pre>
      )}
      {nodes.length > 0 && (
        <>
          <div className="grid gap-1.5 text-xs" data-effect-ci="run-checks">
            {nodes.map(node => (
              <span key={node.id} className="flex items-center gap-2">
                <Badge variant={badge(node.status).variant}>{badge(node.replacedBy ? "replaced" : node.status).label}</Badge>
                <span>{node.id}</span>
                {node.replacedBy && <a href={`/runs/${encodeURIComponent(node.replacedBy.run)}`} className="text-kumo-link hover:underline">by {node.replacedBy.commit.slice(0, 7)}, which landed later</a>}
                {node.reused && <span className="text-kumo-subtle">reused from {node.reused.commit.slice(0, 7)}{node.reused.why && `: ${node.reused.why}`}</span>}
                {node.optional && <span className="text-kumo-subtle">optional</span>}
              </span>
            ))}
          </div>
          <div data-effect-ci="run-graph" className="rounded border border-kumo-hairline">
            <Mermaid source={runGraph(graphNodes)} />
          </div>
        </>
      )}
    </div>
  );
}
