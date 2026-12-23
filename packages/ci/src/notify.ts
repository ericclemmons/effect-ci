import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import type * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type { ApprovalLinks } from "./approval-links.ts"
import type { RuntimeEvent } from "./index.ts"

/** What a run will do or ask, known from its workflow's text before anything runs. */
export type StepAhead =
  | { readonly step: string; /** This event skips it. */ readonly skipped?: true }
  /** An approval's title. It comes before the step that asks it. */
  | { readonly question: string }

/** Whether a step is only a question that the workflow itself asks. */
export const isOwnQuestion = (workflow: string, step: string): boolean =>
  step.startsWith(`${workflow} approval`) && /^( \d+)?$/.test(step.slice(workflow.length + 9))

/** What a notifier sees during a run. Read it with `RunEvent.$match` or `RunEvent.$is`. */
export type RunEvent = Data.TaggedEnum<{
  Started: {
    readonly workflow: string
    /** The repository the run checks out, when it has one, such as `https://github.com/owner/repo.git`. */
    readonly repository?: string
    /** The commit. */
    readonly revision?: string
    /** The run's page. */
    readonly url?: string
    /** What the run will do and ask, in order, as far as the workflow's text says. More may come, such as a step in a loop. */
    readonly steps?: ReadonlyArray<StepAhead>
  }
  StepStarted: { readonly workflow: string; readonly step: string }
  StepFinished: {
    readonly workflow: string
    readonly step: string
    readonly status: "passed" | "replayed" | "failed" | "skipped"
    /** How long it worked, without the time it waited for an answer. None for a step that didn't run. */
    readonly durationMs?: number
  }
  ApprovalRequested: {
    readonly workflow: string
    readonly step: string
    /** Names the question: a step may ask several. */
    readonly request: string
    readonly title: string
    /** What approving does; "" when the request has no summary. */
    readonly summary: string
    readonly approveLabel?: string
    readonly rejectLabel?: string
    /** One-tap answer links, when the host mints them. A GET shows the question; a POST answers it. */
    readonly links?: ApprovalLinks
  }
  ApprovalResolved: {
    readonly workflow: string
    readonly step: string
    readonly request: string
    readonly title: string
    readonly decision: "approved" | "rejected"
    readonly actor?: string
  }
  Finished: { readonly workflow: string; readonly conclusion: "success" | "failure" }
}>

/** `RunEvent.$match(event, {...})` and `RunEvent.$is("Finished")(event)`. */
export const RunEvent = Data.taggedEnum<RunEvent>()

export interface NotifierService {
  /** Names the notifier in warnings, such as `slack`. */
  readonly id: string
  readonly notify: (event: RunEvent) => Effect.Effect<void, unknown>
}

/** A destination for run events. Give a workflow one with `CI.provide`. */
export class Notifier extends Context.Service<Notifier, NotifierService>()("@effect-ci/Notifier") {}

/** Host secrets for notifier layers, resolved when the run builds them. */
export class NotifierSecrets extends Context.Service<NotifierSecrets, {
  readonly resolve: (name: string) => Effect.Effect<Redacted.Redacted<string>, unknown>
}>()("@effect-ci/NotifierSecrets") {}

/** A notifier layer could not start, such as when its secret is not set. */
export class NotifierUnavailable extends Data.TaggedError("NotifierUnavailable")<{ readonly message: string }> {}

/** A notifier layer. Built-in layers read their tokens from the host's secrets. */
export type NotifierLayer = Layer.Layer<Notifier, unknown, NotifierSecrets>

/** A notifier from a function. Each event waits for the one before it. */
export const notifier = (
  id: string,
  notify: (event: RunEvent) => void | Promise<void>,
): Layer.Layer<Notifier> => Layer.succeed(Notifier, {
  id,
  notify: (event) => Effect.tryPromise(async () => notify(event)),
})

/** Where a run came from and where to watch it. */
export interface RunSource {
  readonly repository?: string
  readonly revision?: string
  readonly url?: string
  readonly steps?: ReadonlyArray<StepAhead>
}

export const fromRuntimeEvent = (event: RuntimeEvent, source: RunSource = {}): RunEvent | undefined => {
  switch (event.type) {
    case "workflow.started":
      return RunEvent.Started({ workflow: event.workflowId, ...source })
    case "step.status": {
      if (event.status === "running") return RunEvent.StepStarted({ workflow: event.workflowId, step: event.stepId })
      const status = event.status === "complete" ? "passed"
        : event.status === "reused" || event.status === "verified" ? "replayed"
        : event.status === "failed" || event.status === "warning" ? "failed"
        : event.status === "skipped" ? "skipped"
        : undefined
      return status ? RunEvent.StepFinished({ workflow: event.workflowId, step: event.stepId, status }) : undefined
    }
    case "approval.requested":
      return RunEvent.ApprovalRequested({
        workflow: event.workflowId,
        step: event.stepId,
        request: event.requestId,
        title: event.approval.title,
        summary: event.approval.summary ?? "",
        ...(event.approval.approveLabel ? { approveLabel: event.approval.approveLabel } : {}),
        ...(event.approval.rejectLabel ? { rejectLabel: event.approval.rejectLabel } : {}),
        ...(event.links ? { links: event.links } : {}),
      })
    case "approval.resolved":
      return RunEvent.ApprovalResolved({
        workflow: event.workflowId,
        step: event.stepId,
        request: event.requestId,
        title: event.title ?? event.stepId,
        decision: event.decision,
        ...(event.actor ? { actor: event.actor } : {}),
      })
    case "workflow.completed":
      return RunEvent.Finished({ workflow: event.workflowId, conclusion: event.conclusion })
    default:
      return undefined
  }
}

export interface Notifiers {
  readonly publish: (event: RuntimeEvent) => Effect.Effect<void>
}

/**
 * Builds each layer on its own, so two notifiers never replace each other.
 * Delivery is best effort: a layer that can't be built, or a notifier that
 * fails or takes longer than 20 seconds, prints one warning and gets no more
 * events this run. The run itself never fails because of a notifier.
 */
export const makeNotifiers = (
  layers: ReadonlyArray<NotifierLayer>,
  secrets: NotifierSecrets["Service"],
  scope: Scope.Scope,
  source: RunSource = {},
  /** Asked only when a notifier was built. It runs none of the workflow's code. */
  ahead: Effect.Effect<ReadonlyArray<StepAhead> | undefined> = Effect.undefined,
): Effect.Effect<Notifiers> => Effect.gen(function* () {
  const built = yield* Effect.forEach(layers, (layer) => Layer.buildWithScope(layer, scope).pipe(
    Effect.provideService(NotifierSecrets, secrets),
    Effect.map((context) => Context.get(context, Notifier)),
    Effect.exit,
  ))
  const notifiers: Array<{ readonly service: NotifierService; readonly lock: Semaphore.Semaphore; blocked: boolean }> = []
  for (const exit of built) {
    if (Exit.isSuccess(exit)) {
      notifiers.push({ service: exit.value, lock: yield* Semaphore.make(1), blocked: false })
    } else {
      yield* Console.error(`⚠ ${messageOf(exit.cause)}`)
    }
  }
  const known = notifiers.length ? yield* ahead : undefined
  const started = known ? { ...source, steps: known } : source
  const durationOf = stepTimes()
  return {
    publish: (runtimeEvent) => {
      const durationMs = durationOf(runtimeEvent), told = fromRuntimeEvent(runtimeEvent, started)
      const event = told && durationMs !== undefined && RunEvent.$is("StepFinished")(told) ? { ...told, durationMs } : told
      if (!event || notifiers.length === 0) return Effect.void
      return Effect.forEach(notifiers, (entry) => entry.lock.withPermits(1)(Effect.suspend(() => {
        if (entry.blocked) return Effect.void
        return entry.service.notify(event).pipe(
          Effect.timeout(Duration.seconds(20)),
          Effect.exit,
          Effect.flatMap((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void
            entry.blocked = true
            return Console.error(`⚠ ${entry.service.id}: notification failed, so it gets no more events this run`)
          }),
        )
      })), { concurrency: "unbounded", discard: true })
    },
  }
})

/** Each step's own time as it ends, by the run's clock: not when a notifier gets to hear of it. */
const stepTimes = () => {
  const working = new Map<string, { since: number; ms: number; questions: number }>()
  return (event: RuntimeEvent): number | undefined => {
    if (event.type !== "step.status" && event.type !== "approval.requested" && event.type !== "approval.resolved") return undefined
    const at = Date.parse(event.timestamp), step = working.get(event.stepId)
    if (event.type === "step.status" && event.status === "running") return void (step ?? working.set(event.stepId, { since: at, ms: 0, questions: 0 }))
    if (!step) return undefined
    if (!step.questions) step.ms += at - step.since
    step.since = at
    if (event.type === "approval.requested") step.questions++
    else if (event.type === "approval.resolved") step.questions = Math.max(0, step.questions - 1)
    else if (["complete", "warning", "failed"].includes(event.status)) { working.delete(event.stepId); return Math.max(0, step.ms) }
    return undefined
  }
}

const messageOf = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

/** Keeps one message per run: a line per step, in the order steps finish. */
export const runSummary = () => {
  let title = ""
  let conclusion: "success" | "failure" | undefined
  const lines = new Map<string, string>()
  return {
    add: (event: RunEvent): string => {
      RunEvent.$match(event, {
        Started: ({ workflow }) => { title = workflow },
        StepStarted: () => {},
        StepFinished: ({ step, status }) => {
          lines.set(step, status === "passed" ? `✓ ${step}` : status === "replayed" ? `⚡ ${step} cached`
            : status === "failed" ? `✗ ${step}` : `○ ${step} skipped`)
        },
        ApprovalRequested: ({ request, title: question }) => { lines.set(`approval:${request}`, `⏸ ${question}`) },
        ApprovalResolved: ({ request, title: question, decision, actor }) => {
          lines.set(`approval:${request}`, `${decision === "approved" ? "✓" : "✗"} ${question} ${decision}${actor ? ` by ${actor}` : ""}`)
        },
        Finished: ({ workflow, conclusion: result }) => {
          title = workflow
          conclusion = result
        },
      })
      const status = conclusion === "success" ? "✓ passed" : conclusion === "failure" ? "✗ failed" : "running"
      return [`${title}: ${status}`, ...lines.values()].join("\n")
    },
  }
}
