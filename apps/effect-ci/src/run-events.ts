/** What a run's events say: how a check ended, and what the run asks a person. The run page loads this too, so it needs nothing of the host's. */
import type { HostStep } from "./run-steps.ts";

/** What became of a task inside a check's command (packages/ci/src/internal.ts `CallTask`). */
interface CallTask { readonly id: string; readonly result: "passed" | "failed" | "reused" | "not run"; readonly of: number }

/** How a failed check ended, and why, for people. */
export interface CheckFailure {
  /** The command's exit code. Absent: it never gave one. */
  readonly exitCode?: number;
  readonly lines: ReadonlyArray<string>;
}

/** How one check ended, as the host saw it. For people only: nothing is decided from it. */
export interface CheckEnd {
  readonly check: string;
  /** `cancelled`: a newer commit has it, or a check it follows failed. */
  readonly result: "passed" | "failed" | "reused" | "cancelled";
  /** A failure that doesn't fail the run (`CI.optional`). */
  readonly optional?: true;
  /** Its Container had the project's dependencies, or installed them. */
  readonly dependencies?: "ready" | "installed";
  /** Why it was cancelled, reused, or why it installed. */
  readonly why?: string;
  /** Why no signed pass (`CI.trusted`) stood in for it. */
  readonly unsigned?: string;
  /** The commit whose run a reused check's pass is. */
  readonly commit?: string;
  /** Failed as the answer to its approval was no: `rejected by <who>`. */
  readonly rejected?: string;
  /** How it failed, and the target that runs it (`ci run <target>`). */
  readonly failure?: CheckFailure & { readonly target: string };
  /** The command that looks inside a failed check, where one may (ssh.ts). */
  readonly debug?: { readonly command: string };
  /** The checks it waited for. */
  readonly after?: ReadonlyArray<string>;
  /** Why it ran, where its host knows for certain (standalone-worker.ts adds it). */
  readonly because?: HostStep["because"];
  /** Files it wrote that hold a secret's placeholder (standalone-worker.ts adds it). */
  readonly notes?: ReadonlyArray<string>;
  /** What ran inside its command, for `ci profile` (standalone-worker.ts adds it). */
  readonly spans?: ReadonlyArray<{ readonly name: string; readonly start: number; readonly end: number; readonly task?: CallTask }> | undefined;
}

export interface RunEvent { readonly type?: string; readonly stepName?: unknown; readonly output?: unknown; readonly error?: { readonly message?: unknown } }

/** `check:"<check>"-1`, after `<image>:` in a project's own image. */
export const checkEndOf = (event: RunEvent): CheckEnd | undefined => {
  if (event.type !== "step_completed" || typeof event.stepName !== "string" || !/^(?:[^:["]+:)?check:"/.test(event.stepName)) return undefined;
  let value = event.output;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return undefined; } }
  const end = value as Partial<CheckEnd> | null | undefined;
  return typeof end?.check === "string" && ["passed", "failed", "reused", "cancelled"].includes(end.result!) ? end as CheckEnd : undefined;
};

/** A request the run published (github-cloudflare's approval handler), with where to answer it. */
export interface PushApproval {
  readonly requestId: string;
  readonly stepId: string;
  readonly title: string;
  readonly summary: string;
  readonly approveLabel?: string;
  readonly rejectLabel?: string;
  /** The host's release that asked it. */
  readonly release?: string;
  /** The host's approval route: POST {"decision":"approved"|"rejected"}. */
  readonly url: string;
  readonly runUrl: string;
}

const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;

export const pushApprovalOf = (event: RunEvent, runUrl: string): PushApproval | undefined => {
  if (event.type !== "step_completed" || typeof event.stepName !== "string" || !event.stepName.includes("approval:request:")) return undefined;
  let value = event.output;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return undefined; } }
  const approval = (value as { approval?: Record<string, unknown> } | undefined)?.approval;
  const [requestId, stepId, title, path] = [approval?.requestId, approval?.stepId, approval?.title, approval?.path].map(text);
  // The summary is optional: without one, the prompt shows the title alone.
  const summary = text(approval?.summary) ?? "";
  if (!approval || !requestId || !stepId || !title || !path || !/^runs\/[A-Za-z0-9_-]+\/approvals\/[^/]+$/.test(path)) return undefined;
  const [approveLabel, rejectLabel, release] = [approval.approveLabel, approval.rejectLabel, approval.release].map(text);
  return { requestId, stepId, title: title.replace(/[\r\n]+/g, " "), summary, ...(approveLabel ? { approveLabel } : {}),
    ...(rejectLabel ? { rejectLabel } : {}), ...(release ? { release } : {}), url: new URL(`/${path}`, runUrl).href, runUrl };
};

/** The answer a run got to one of its requests (github-cloudflare's approval handler). */
export const answeredOf = (event: RunEvent): { readonly requestId: string; readonly decision: string; readonly actor: string } | undefined => {
  if (event.type !== "step_completed" || typeof event.stepName !== "string" || !event.stepName.includes("approval:answered:")) return undefined;
  let value = event.output;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return undefined; } }
  const answered = (value as { answered?: Record<string, unknown> } | undefined)?.answered;
  const [requestId, decision, actor] = [answered?.requestId, answered?.decision, answered?.actor].map(text);
  return requestId && decision && actor ? { requestId, decision, actor } : undefined;
};
