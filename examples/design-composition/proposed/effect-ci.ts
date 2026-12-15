// Type-only sketch of the proposed `effect-ci` surface, layered on the real
// package. Real exports are re-exported; new ones are `declare`d so the three
// candidate workflows typecheck against Effect's real types. No runtime.
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type { Pipeable } from "effect/Pipeable"
import type * as Schema from "effect/Schema"
import * as CI from "@effect-ci/ci"

export { all, env, Event, Workspace, type ApprovalRequest } from "@effect-ci/ci"

// ── Shared ──────────────────────────────────────────────────────────────────

/** A named node in the plan. Yield it to depend on it; it runs once per run. */
export interface Step<A> extends Effect.Effect<A, StepError, Requirements> {}

/** Provided by the runner. Users never write this type. */
declare class Runner extends Context.Service<Runner, unknown>()("effect-ci/Runner") {}
type Requirements = Runner

export declare class StepError extends Error {
  readonly step: string
}

export interface Workflow<A> extends Pipeable {
  readonly id: string
  readonly effect: Effect.Effect<A, StepError, Requirements | CI.WorkflowEvent | Approval | Notifier>
}

// ── Shape A: steps you yield (recommended) ──────────────────────────────────

export declare const step: <A>(
  id: string,
  body: () => Generator<any, A, any>,
) => Step<A>

/** Checkout plus the install the lockfile implies. One plan node: `install`. */
export declare const workspace: Step<CI.Workspace>

/** Its own plan node. The host or a layer decides who answers. */
export declare const approval: (request: CI.ApprovalRequest) => Step<void>

/** Undo `self` once when it, or anything after it, fails. */
export declare const rollback: (undo: Step<unknown>) => <A>(self: Step<A>) => Step<A>

export declare const workflow: <A>(
  id: string,
  body: (context: { readonly event: CI.Event }) => Generator<any, A, any>,
) => Workflow<A>

/**
 * Give a workflow layers, such as notifiers. Notifiers stack: each one gets
 * every event. Approvals race: the first answer wins (terminal, Slack, or the
 * run's Answer URL).
 */
export declare const provide: (
  ...layers: ReadonlyArray<Layer.Layer<Notifier> | Layer.Layer<Approval> | Layer.Layer<Notifier | Approval>>
) => <A>(self: Workflow<A>) => Workflow<A>

// ── Notifications ───────────────────────────────────────────────────────────

/** What a notifier sees. Match it with `RunEvent.$match`, never `_tag`. */
export type RunEvent =
  | { readonly _tag: "Started"; readonly workflow: string; readonly url: string }
  | { readonly _tag: "StepFinished"; readonly workflow: string; readonly step: string; readonly status: "passed" | "failed" | "replayed" | "skipped" }
  | { readonly _tag: "ApprovalRequested"; readonly workflow: string; readonly title: string; readonly summary: string; readonly url: string }
  | { readonly _tag: "ApprovalResolved"; readonly workflow: string; readonly title: string; readonly decision: "approved" | "rejected"; readonly actor?: string }
  | { readonly _tag: "Finished"; readonly workflow: string; readonly conclusion: "success" | "failure"; readonly url: string }

export declare const RunEvent: {
  readonly $match: <R>(event: RunEvent, cases: {
    readonly [K in RunEvent["_tag"]]: (event: Extract<RunEvent, { readonly _tag: K }>) => R
  }) => R
}

/** Delivery is best effort: a notifier that fails never fails the run. */
export interface NotifierShape {
  readonly notify: (event: RunEvent) => Effect.Effect<void>
}

export declare class Notifier extends Context.Service<Notifier, NotifierShape>()("effect-ci/Notifier") {}

export interface ApprovalShape {
  readonly request: (request: CI.ApprovalRequest & { readonly url: string }) => Effect.Effect<"approved" | "rejected">
}

/** Who answers approvals. The terminal by default; Slack when its layer is provided. */
export declare class Approval extends Context.Service<Approval, ApprovalShape>()("effect-ci/Approval") {}

/** Write your own notifier with a promise; the runner bounds and isolates it. */
export declare const notifier: (
  id: string,
  notify: (event: RunEvent) => Promise<void>,
) => Layer.Layer<Notifier>

/** A host-approved secret, read where the layer is built. */
export declare const secret: (name: string) => Effect.Effect<string, StepError>

// ── Shape B: one pipeline ───────────────────────────────────────────────────

/** A pipeline stage: takes the workspace before it, returns the one after it. */
export interface Stage<In, Out> extends Pipeable {
  readonly id: string
  readonly _In: (_: In) => void
  readonly _Out: () => Out
}

export declare const checkout: Stage<void, CI.Workspace>
export declare const exec: (id: string, command: string) => Stage<CI.Workspace, CI.Workspace>
export declare const fork: <const Branches extends Record<string, Stage<CI.Workspace, CI.Workspace>>, K extends keyof Branches>(
  branches: Branches,
  keep: K,
) => Stage<CI.Workspace, CI.Workspace>
export declare const approve: (request: CI.ApprovalRequest) => Stage<CI.Workspace, CI.Workspace>
export declare const withEnv: (name: string) => (stage: Stage<CI.Workspace, CI.Workspace>) => Stage<CI.Workspace, CI.Workspace>
export declare const undo: (rollback: Stage<CI.Workspace, CI.Workspace>) => (stage: Stage<CI.Workspace, CI.Workspace>) => Stage<CI.Workspace, CI.Workspace>
export declare const pipeline: <A>(
  id: string,
  first: Stage<void, A>,
  ...rest: ReadonlyArray<Stage<CI.Workspace, CI.Workspace>>
) => Workflow<CI.Workspace>

// ── Shape C: effect/workflow with layers ────────────────────────────────────

/** A workspace whose results an activity can persist. */
export interface DurableWorkspace {
  readonly exec: (command: string) => Effect.Effect<DurableWorkspace, StepError>
}

/** Schemas that let activities persist workspaces and command failures. */
export declare const DurableWorkspace: Schema.Codec<DurableWorkspace, string>
export declare const CommandFailed: Schema.Codec<StepError, string>

/** The checked-out, installed workspace as a service. */
export declare class ReadyWorkspace extends Context.Service<ReadyWorkspace, DurableWorkspace>()("effect-ci/ReadyWorkspace") {
  /** Checkout plus the inferred install, built once per workflow execution. */
  static readonly layer: Layer.Layer<ReadyWorkspace>
}

/** Who answers in shape C: post the question, then complete the deferred with the token. */
export interface DurableApprovalShape {
  readonly request: (request: CI.ApprovalRequest & { readonly token: string }) => Effect.Effect<void>
}
export declare class DurableApproval extends Context.Service<DurableApproval, DurableApprovalShape>()("effect-ci/DurableApproval") {
  static readonly terminal: Layer.Layer<DurableApproval>
}

/** Run a `effect/workflow` handler layer as an Effect CI program. */
export declare const fromWorkflow: (
  layer: Layer.Layer<never, never, any>,
) => Workflow<void>
