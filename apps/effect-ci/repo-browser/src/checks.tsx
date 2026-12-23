import { Badge } from "@cloudflare/kumo";
import { useEffect, useSyncExternalStore } from "react";
import type { ArtifactsSlots } from "./components/kumo/artifacts/artifacts-slots";

// Effect CI on top of the block: each commit's run and checks, from the host's
// GET /api/checks (src/commit-checks.ts). Rows on screen ask together, in one request.

type Status = "passed" | "failed" | "running" | "waiting" | "skipped" | "replaced" | "superseded";
interface CommitChecks {
  readonly run: string;
  readonly status: Status;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly status: Status }>;
  /** It has no run: `run` is this commit's. */
  readonly sameAs?: string;
  readonly why?: string;
}

const known = new Map<string, CommitChecks | null>();
const wanted = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
let flush: ReturnType<typeof setTimeout> | undefined;

const key = (repo: string, hash: string) => `${repo}@${hash}`;
const unfinished = (checks: CommitChecks | null | undefined) =>
  checks === undefined || checks?.status === "running" || checks?.status === "waiting";

const load = async () => {
  flush = undefined;
  const batches = [...wanted];
  wanted.clear();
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

/** A commit's checks: undefined while loading, null when no run answers it. Unfinished runs refresh every 10 s. */
function useCommitChecks(repo: string, hash: string) {
  const checks = useSyncExternalStore(subscribe, () => known.get(key(repo, hash)));
  const pending = unfinished(checks);
  useEffect(() => {
    if (!pending) return;
    if (!known.has(key(repo, hash))) request(repo, hash);
    const timer = setInterval(() => request(repo, hash), 10_000);
    return () => clearInterval(timer);
  }, [repo, hash, pending]);
  return checks;
}

const badges = {
  passed: { variant: "success", label: "Passed" },
  failed: { variant: "error", label: "Failed" },
  running: { variant: "info", label: "Running" },
  waiting: { variant: "warning", label: "Waiting" },
  skipped: { variant: "neutral", label: "Skipped" },
  replaced: { variant: "neutral", label: "Replaced" },
  superseded: { variant: "neutral", label: "Superseded" },
} as const;

function StatusBadge({ status }: { status: Status }) {
  const { variant, label } = badges[status];
  return <Badge variant={variant}>{label}</Badge>;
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

export const effectCISlots: ArtifactsSlots = { commitStatus: CommitStatus, commitDetails: CommitDetails };
