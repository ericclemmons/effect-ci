// What Effect CI says about each commit the repository browser shows: the run
// that answers a pushed commit (artifacts-push.ts) and how its checks went.
import { supersededBy } from "./superseded.ts";
import { artifactsRunId, landedRunId, landedRunKey, queueRunId, queueRunKey, type AnsweredBy, type RunIndex } from "./artifacts-push.ts";
import type { LatestRun } from "./host-object.ts";
import type { CheckEnd } from "./run-events.ts";

export type CheckStatus = "passed" | "failed" | "running" | "waiting" | "skipped" | "replaced" | "superseded";

/** A commit that landed later and passed a check first, and its run. */
export interface ReplacedBy { readonly commit: string; readonly run: string }

export interface CommitChecks {
  readonly run: string;
  readonly status: CheckStatus;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly status: CheckStatus }>;
  /** The newest commit that took over one of its checks. */
  readonly replacedBy?: ReplacedBy;
  /** The newer commit whose run has the checks this one's run was cancelled for. None failed. */
  readonly supersededBy?: string;
  /** It has no run: nothing its checks read changed since this commit, whose run is `run`. */
  readonly sameAs?: string;
  /** Why nothing had to run, when it is more than that. */
  readonly why?: string;
}

interface RunNode { readonly replacedBy?: ReplacedBy; readonly id?: unknown; readonly status?: unknown; readonly optional?: unknown }

const nodeStatus = (status: unknown): CheckStatus =>
  status === "complete" ? "passed" : status === "skipped" ? "skipped" :
  status === "errored" || status === "failed" || status === "terminated" ? "failed" :
  status === "waiting" ? "waiting" : "running";

/** `output` with the checks in `by` marked as skipped for a newer commit. */
export const markReplaced = <A>(output: A, by: Readonly<Record<string, string>>, runOf: (commit: string) => string): A => {
  const nodes = (output as { readonly nodes?: ReadonlyArray<RunNode> } | undefined)?.nodes;
  if (!nodes) return output;
  return { ...output, nodes: nodes.map(node => {
    const id = String(node.id), commit = Object.hasOwn(by, id) ? by[id] : undefined;
    return commit ? { ...node, status: "skipped", replacedBy: { commit, run: runOf(commit) } } : node;
  }) };
};
/** `output` with where each reused check's pass comes from, and why it counts. */
export const markReused = <A>(output: A, ends: ReadonlyArray<CheckEnd>): A => {
  const nodes = (output as { readonly nodes?: ReadonlyArray<RunNode> } | undefined)?.nodes;
  const reused = new Map(ends.flatMap(({ check, result, commit, why }) => result === "reused" && commit ? [[check, { commit, why }]] : []));
  return nodes && reused.size ? { ...output, nodes: nodes.map(node => reused.has(String(node.id)) ? { ...node, reused: reused.get(String(node.id)) } : node) } : output;
};
/** The commit a finished run left a check to. */
export const replacedBy = (output: unknown): ReplacedBy | undefined =>
  (output as { readonly nodes?: ReadonlyArray<RunNode> } | undefined)?.nodes?.find(node => node.replacedBy)?.replacedBy;

/** A finished run passes only when every required check passed or was skipped. */
export const commitChecks = (run: string, instance: { readonly status: string; readonly output?: unknown; readonly error?: { readonly message?: unknown } | null }): CommitChecks => {
  const nodes = ((instance.output as { readonly nodes?: ReadonlyArray<RunNode> } | undefined)?.nodes ?? [])
    .filter((node): node is RunNode & { readonly id: string } => typeof node.id === "string" && node.id !== "checkout");
  const checks = nodes.map(node => ({ name: node.id, status: node.replacedBy ? "replaced" as const : nodeStatus(node.status) }));
  const replaced = replacedBy(instance.output), superseded = instance.status === "errored" ? supersededBy(instance.error?.message) : undefined;
  const failed = nodes.some((node, index) => node.optional !== true && checks[index]!.status === "failed");
  const status: CheckStatus = instance.status === "complete" ? (failed ? "failed" : replaced ? "replaced" : "passed")
    : superseded ? "superseded"
    : instance.status === "errored" || instance.status === "terminated" ? "failed"
    : instance.status === "waiting" ? "waiting" : "running";
  return { run, status, checks, ...(replaced ? { replacedBy: replaced } : {}), ...(superseded ? { supersededBy: superseded } : {}) };
};

/** Each commit's run, read together; commits without a run are left out. `branches`: the default one, then the others that move through the host. */
export const commitsChecks = async (workflow: Workflow, index: RunIndex, repo: string, commits: ReadonlyArray<string>, branches: ReadonlyArray<string>) => {
  const entries = await Promise.all(commits.map(async (commit): Promise<readonly [string, CommitChecks] | undefined> => {
    // Its push run, else (a commit only ever pushed to a protected branch) its MergeQueue run there, or that branch's own.
    for (const [key, own] of [[commit, artifactsRunId(repo, commit)] as const, ...branches.flatMap(branch =>
      [[queueRunKey(branch, commit), queueRunId(repo, branch, commit)], [landedRunKey(branch, commit), landedRunId(repo, branch, commit)]] as const)]) {
      const of = async (run: string) => commitChecks(run, await (await workflow.get(run)).status());
      try { return [commit, await of((await index.runFor(repo, key).catch(() => undefined)) ?? own)]; } catch { /* no run */ }
      const by: AnsweredBy | undefined = await index.answeredBy?.(own).catch(() => undefined);
      // Only a green run answers, also once its record is gone.
      if (by) return [commit, { ...await of(by.run).catch(() => ({ run: by.run, checks: [] })), ...(by.checks ? { checks: by.checks.map(name => ({ name, status: "passed" as const })) } : {}), status: "passed", sameAs: by.commit, ...(by.why ? { why: by.why } : {}) }];
    }
    return undefined;
  }));
  return Object.fromEntries(entries.filter(entry => entry !== undefined));
};

/** Each repository's newest run and how it went: one read of the host's Object, and each run's own status. */
export const latestChecks = async (workflow: Workflow, latest: Readonly<Record<string, LatestRun>>) => {
  const entries = await Promise.all(Object.entries(latest).map(async ([repo, { run, at }]) => {
    try { return [repo, { run, at, status: commitChecks(run, await (await workflow.get(run)).status()).status }] as const; }
    catch { return undefined; } // Its record is gone.
  }));
  return Object.fromEntries(entries.filter(entry => entry !== undefined));
};

const repoName = /^[A-Za-z0-9._-]{1,100}$/;
/** `GET /api/checks?repo=<name>&commits=<sha>,<sha>`: at most 100 full commit hashes. `?repos=<name>,<name>`: the newest run of each. */
export const checksRoute = async (request: Request, workflow: () => Workflow, index: () => RunIndex,
  latestRuns: (repos: ReadonlyArray<string>) => Promise<Readonly<Record<string, LatestRun>>>, branches: (repo: string) => Promise<ReadonlyArray<string>>): Promise<Response> => {
  const url = new URL(request.url), repos = url.searchParams.get("repos")?.split(",");
  if (repos) return repos.length > 100 || !repos.every(repo => repoName.test(repo)) ? new Response("Pass ?repos=<name>,<name> (at most 100)\n", { status: 400 })
    : Response.json({ repos: await latestChecks(workflow(), await latestRuns(repos)) }, { headers: { "cache-control": "no-store" } });
  const repo = url.searchParams.get("repo") ?? "";
  const commits = (url.searchParams.get("commits") ?? "").split(",").filter(Boolean);
  if (!repoName.test(repo) || commits.length > 100 || !commits.every(commit => /^[0-9a-f]{40,64}$/.test(commit)))
    return new Response("Pass ?repo=<name>&commits=<sha>,<sha> (at most 100)\n", { status: 400 });
  return Response.json({ commits: await commitsChecks(workflow(), index(), repo, commits, await branches(repo)) }, { headers: { "cache-control": "no-store" } });
};
