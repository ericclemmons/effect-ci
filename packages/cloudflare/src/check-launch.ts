/**
 * Event-driven checks. The run's Workflow launches a check command in its Container's Durable
 * Object and waits on `step.waitForEvent`. The Object runs the command (and, for a check, its
 * supersession) and sends the run its result as an event. No Workflow invocation sits on a
 * multi-minute RPC or polls a result while the check runs.
 */

import type { Because, CheckVariables } from "./branch-supersede.ts"
import type { TimedSpan } from "./setup-times.ts"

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
  /** Runs first, untraced and with an environment of its own: the check's install. The command starts only once it passed. */
  readonly before?: { readonly command: string; readonly cwd: string; readonly environment?: Record<string, string> | undefined }
  /** Supersede this command by inputs on the run's branch (branch-supersede.ts). The Object builds
   * the branch's options from `context`, the host's own run description (`checkSupersede`). */
  readonly supersede?: { readonly run: string; readonly commit: string; readonly variables?: CheckVariables | undefined; readonly context: unknown }
}

/** What a command did inside and why it ran, for people only. */
export interface CommandRan { readonly calls?: ReadonlyArray<TimedSpan>; readonly because?: Because; /** Files it wrote that hold a secret's placeholder. */ readonly notes?: ReadonlyArray<string> }

/** What a launch's `before` did. `failed`: the launch's result is its own, and the command never started. */
export interface BeforeRan { readonly stdout: string; readonly stderr: string; readonly span: TimedSpan; readonly failed?: true }

/** The completion event's payload: the command's result, or why there is none. */
export type CheckOutcome =
  | { readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly truncated?: true; readonly outOfMemory?: true
    /** What ran inside the command. For people only. */
    readonly calls?: ReadonlyArray<TimedSpan>
    readonly because?: Because
    readonly before?: BeforeRan }
  /** `reason`: what is known of why, for the person who pushed. `neverStarted`: surely nothing of the command ran. */
  | { readonly error: string; readonly reason?: string; readonly outOfMemory?: true; readonly neverStarted?: true }

/** Event types allow `[a-zA-Z0-9_-]` only. */
export const checkEventType = (id: string) => `check-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`

/** A launch id: random, journaled by the launch step, so a replayed run waits on the same event. */
export const checkLaunchId = () => crypto.randomUUID().replaceAll("-", "")

// An event payload is at most 1 MiB; a step's output too. Keep each stream's last 256 KiB.
const outputLimit = 256 * 1024

const tail = (text: string): [string, boolean] =>
  text.length <= outputLimit ? [text, false] : [`… (${text.length - outputLimit} characters cut)\n${text.slice(-outputLimit)}`, true]

/** What `before` printed, next to the command's own output: how it began, and its end. */
export const beforeOutput = (text: string): string =>
  text.length <= 65_536 ? text : `${text.slice(0, 4096)}\n… (${text.length - 65_536} characters cut)\n${text.slice(-61_440)}`

export const checkOutcome = (result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly outOfMemory?: true }): CheckOutcome => {
  const [stdout, cutOut] = tail(result.stdout), [stderr, cutErr] = tail(result.stderr)
  return { exitCode: result.exitCode, stdout, stderr, ...(cutOut || cutErr ? { truncated: true as const } : {}), ...(result.outOfMemory ? { outOfMemory: true as const } : {}) }
}
