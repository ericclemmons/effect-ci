/**
 * Event-driven checks. The run's Workflow launches a check command in its Container's Durable
 * Object and waits on `step.waitForEvent`. The Object runs the command (and, for a check, its
 * supersession) and sends the run its result as an event. No Workflow invocation sits on a
 * multi-minute RPC or polls a result while the check runs.
 */

/** What a Container's Durable Object needs to run one command and report it to its run. */
export interface CheckLaunch {
  /** This launch, unique in its run; the completion event's type is `checkEventType(id)`. */
  readonly id: string
  /** The run's Workflow instance, which the result is sent to. */
  readonly instance: string
  readonly command: string
  readonly cwd: string
  readonly stepId: string
  readonly root: string
  /** Supersede this command by inputs on the run's branch (branch-supersede.ts). The Object builds
   * the branch's options from `context`, the host's own run description (`checkSupersede`). */
  readonly supersede?: { readonly run: string; readonly commit: string; readonly context: unknown }
}

/** A command's environment: what the host grants it (its secrets, the run's event), then what the
 * host itself tells it, which no granted secret of the same name overrides. */
export const launchEnvironment = (granted: Readonly<Record<string, string>> | undefined,
  told: Readonly<Record<string, string>> | undefined): Record<string, string> => ({ ...granted, ...told })

/** The completion event's payload: the command's result, or why there is none. */
export type CheckOutcome =
  | { readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly truncated?: true }
  | { readonly error: string }

/** Event types allow `[a-zA-Z0-9_-]` only. */
export const checkEventType = (id: string) => `check-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`

/** A launch id: random, journaled by the launch step, so a replayed run waits on the same event. */
export const checkLaunchId = () => crypto.randomUUID().replaceAll("-", "")

// An event payload is at most 1 MiB; a step's output too. Keep each stream's last 256 KiB.
const outputLimit = 256 * 1024

const tail = (text: string): [string, boolean] =>
  text.length <= outputLimit ? [text, false] : [`… (${text.length - outputLimit} characters cut)\n${text.slice(-outputLimit)}`, true]

export const checkOutcome = (result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }): CheckOutcome => {
  const [stdout, cutOut] = tail(result.stdout), [stderr, cutErr] = tail(result.stderr)
  return { exitCode: result.exitCode, stdout, stderr, ...(cutOut || cutErr ? { truncated: true as const } : {}) }
}
