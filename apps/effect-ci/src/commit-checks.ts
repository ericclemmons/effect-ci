// What Effect CI says about each commit the repository browser shows: the run
// that answers a pushed commit (artifacts-push.ts) and how its checks went.
import { artifactsRunId, queueRunId, queueRunKey, type RunIndex } from "./artifacts-push.ts";

export type CheckStatus = "passed" | "failed" | "running" | "waiting" | "skipped";

export interface CommitChecks {
  readonly run: string;
  readonly status: CheckStatus;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly status: CheckStatus }>;
}

interface RunNode { readonly id?: unknown; readonly status?: unknown; readonly optional?: unknown }

const nodeStatus = (status: unknown): CheckStatus =>
  status === "complete" ? "passed" : status === "skipped" ? "skipped" :
  status === "errored" || status === "failed" || status === "terminated" ? "failed" :
  status === "waiting" ? "waiting" : "running";

/** A finished run passes only when every required check passed or was skipped (as hosted.mjs reads it). */
export const commitChecks = (run: string, instance: { readonly status: string; readonly output?: unknown }): CommitChecks => {
  const nodes = ((instance.output as { readonly nodes?: ReadonlyArray<RunNode> } | undefined)?.nodes ?? [])
    .filter((node): node is RunNode & { readonly id: string } => typeof node.id === "string" && node.id !== "checkout");
  const checks = nodes.map(node => ({ name: node.id, status: nodeStatus(node.status) }));
  const failed = nodes.some((node, index) => node.optional !== true && checks[index]!.status === "failed");
  const status: CheckStatus = instance.status === "complete" ? (failed ? "failed" : "passed")
    : instance.status === "errored" || instance.status === "terminated" ? "failed"
    : instance.status === "waiting" ? "waiting" : "running";
  return { run, status, checks };
};

/** Each commit's run, read together; commits without a run are left out. */
export const commitsChecks = async (workflow: Workflow, index: RunIndex, repo: string, commits: ReadonlyArray<string>) => {
  const entries = await Promise.all(commits.map(async (commit): Promise<readonly [string, CommitChecks] | undefined> => {
    // Its push run, else (a commit only ever pushed to the protected branch) its MergeQueue run.
    const runs = [(await index.runFor(repo, commit).catch(() => undefined)) ?? artifactsRunId(repo, commit),
      (await index.runFor(repo, queueRunKey(commit)).catch(() => undefined)) ?? queueRunId(repo, commit)];
    for (const run of runs) {
      try {
        const instance = await workflow.get(run);
        return [commit, commitChecks(run, await instance.status())];
      } catch { /* the next */ }
    }
    return undefined;
  }));
  return Object.fromEntries(entries.filter(entry => entry !== undefined));
};

/** `GET /api/checks?repo=<name>&commits=<sha>,<sha>`: at most 100 full commit hashes. */
export const checksRoute = async (request: Request, workflow: () => Workflow, index: () => RunIndex): Promise<Response> => {
  const url = new URL(request.url);
  const repo = url.searchParams.get("repo") ?? "";
  const commits = (url.searchParams.get("commits") ?? "").split(",").filter(Boolean);
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || commits.length > 100 || !commits.every(commit => /^[0-9a-f]{40,64}$/.test(commit)))
    return new Response("Pass ?repo=<name>&commits=<sha>,<sha> (at most 100)\n", { status: 400 });
  return Response.json({ commits: await commitsChecks(workflow(), index(), repo, commits) }, { headers: { "cache-control": "no-store" } });
};
