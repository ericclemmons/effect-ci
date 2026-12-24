import { useEffect, useSyncExternalStore } from "react";
import type { ArtifactsSlots } from "./components/kumo/artifacts/artifacts-slots";
import { ago } from "./time";

// Effect CI on top of the block: each commit's run and checks, from the host's
// GET /api/checks (src/commit-checks.ts), and each repository's newest run. Rows on screen ask together, in one request.

type Status = "passed" | "failed" | "running" | "waiting" | "skipped" | "replaced" | "superseded";
interface CommitChecks {
  readonly run: string;
  readonly status: Status;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly status: Status }>;
  /** It has no run: `run` is this commit's. */
  readonly sameAs?: string;
  readonly why?: string;
}

/** A repository's newest run, and when it started. */
interface LatestRun { readonly run: string; readonly at: number; readonly status: Status }

const known = new Map<string, CommitChecks | null>();
const latest = new Map<string, LatestRun | null>();
const wanted = new Map<string, Set<string>>();
const wantedRepos = new Set<string>();
const listeners = new Set<() => void>();
let flush: ReturnType<typeof setTimeout> | undefined;

const key = (repo: string, hash: string) => `${repo}@${hash}`;
const unfinished = (checks: { readonly status: Status } | null | undefined) =>
  checks === undefined || checks?.status === "running" || checks?.status === "waiting";

const load = async () => {
  flush = undefined;
  const batches = [...wanted], repos = [...wantedRepos];
  wanted.clear();
  wantedRepos.clear();
  for (let start = 0; start < repos.length; start += 100) {
    const names = repos.slice(start, start + 100);
    const response = await fetch(`/api/checks?repos=${names.map(encodeURIComponent).join(",")}`).catch(() => undefined);
    if (!response?.ok) continue;
    const body = (await response.json()) as { repos: Record<string, LatestRun> };
    for (const name of names) latest.set(name, Object.hasOwn(body.repos, name) ? body.repos[name]! : null);
  }
  await Promise.all(batches.map(async ([repo, hashes]) => {
    const list = [...hashes];
    for (let start = 0; start < list.length; start += 100) {
      const commits = list.slice(start, start + 100);
      const response = await fetch(`/api/checks?repo=${encodeURIComponent(repo)}&commits=${commits.join(",")}`).catch(() => undefined);
      if (!response?.ok) continue;
      const body = (await response.json()) as { commits: Record<string, CommitChecks> };
      for (const hash of commits) known.set(key(repo, hash), body.commits[hash] ?? null);
    }
  }));
  for (const listener of listeners) listener();
};

const request = (repo: string, hash: string) => {
  let hashes = wanted.get(repo);
  if (!hashes) wanted.set(repo, hashes = new Set());
  hashes.add(hash);
  flush ??= setTimeout(load, 0);
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const requestLatest = (repo: string) => {
  wantedRepos.add(repo);
  flush ??= setTimeout(load, 0);
};

/** Asks now, and every 10 s while its run isn't over. */
function useRefreshed<A extends { readonly status: Status }>(value: A | null | undefined, ask: () => void, of: string) {
  const pending = unfinished(value);
  useEffect(() => {
    if (!pending) return;
    if (value === undefined) ask();
    const timer = setInterval(ask, 10_000);
    return () => clearInterval(timer);
  }, [of, pending]);
  return value;
}

/** A commit's checks: undefined while loading, null when no run answers it. Unfinished runs refresh every 10 s. */
export function useCommitChecks(repo: string, hash: string) {
  return useRefreshed(useSyncExternalStore(subscribe, () => known.get(key(repo, hash))), () => request(repo, hash), key(repo, hash));
}

const marks: Record<Status, readonly [mark: string, label: string]> = {
  passed: ["✓", "Passed"], failed: ["✗", "Failed"], running: ["◐", "Running"], waiting: ["⏸\ufe0e", "Waiting"],
  skipped: ["–", "Skipped"], replaced: ["↷", "Replaced"], superseded: ["↷", "Superseded"],
};

function StatusBadge({ status }: { status: Status }) {
  const [mark, label] = marks[status];
  return <span className="status" data-status={status}><span aria-hidden>{mark}</span> {label}</span>;
}

const nothingToRun = ({ sameAs, why }: CommitChecks) => sameAs && (why ?? `nothing to run, same as ${sameAs.slice(0, 7)}`);

/** The run's status, linking to the run. */
function CommitStatus({ repo, hash }: { repo: string; hash: string }) {
  const checks = useCommitChecks(repo, hash);
  if (!checks) return null;
  return (
    <a href={`/runs/${encodeURIComponent(checks.run)}`} title={nothingToRun(checks) ?? `Run ${checks.run}`} className="shrink-0 no-underline">
      <StatusBadge status={checks.status} />
    </a>
  );
}

/** Every check of the commit's run, under the commit message. */
function CommitDetails({ repo, hash }: { repo: string; hash: string }) {
  const checks = useCommitChecks(repo, hash);
  if (!checks) return null;
  return (
    <div data-effect-ci="checks" className="grid shrink-0 gap-1.5 border-b border-kumo-hairline px-4 py-3 text-xs">
      <span className="flex items-center gap-2 text-kumo-subtle">
        <span className="font-semibold text-kumo-default">Checks</span>
        <a href={`/runs/${encodeURIComponent(checks.run)}`} className="font-mono text-kumo-link hover:underline">{checks.run}</a>
        {nothingToRun(checks)}
      </span>
      {checks.checks.map(check => (
        <span key={check.name} className="flex items-center gap-2">
          <StatusBadge status={check.status} />
          <span className="text-kumo-default">{check.name}</span>
        </span>
      ))}
    </div>
  );
}

/** How the repository's newest run went, on any branch, and when it started. */
function RepoStatus({ repo }: { repo: string }) {
  const run = useRefreshed(useSyncExternalStore(subscribe, () => latest.get(repo)), () => requestLatest(repo), repo);
  if (!run) return <span className="repo-run" />;
  return (
    <a href={`/runs/${encodeURIComponent(run.run)}`} title="Its last run" className="repo-run">
      <span className="text-kumo-subtle">{ago(run.at)}</span><StatusBadge status={run.status} />
    </a>
  );
}

export const effectCISlots: ArtifactsSlots = { repoStatus: RepoStatus, commitStatus: CommitStatus, commitDetails: CommitDetails };
