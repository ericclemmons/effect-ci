import * as Data from "effect/Data"
import type { SourceReference } from "./index.ts"
import type { SourceComparison } from "./source-changes.ts"

/** Who sent the event. A local run and a GitHub manual run are both `Dispatch`; `raw.provider` tells them apart. */
export type EventProvider = "local" | "github" | "gitlab" | "artifacts" | "cloudflare"

/** Fields every event has. */
export interface EventFields {
  /** The branch or tag, such as `refs/heads/main`. Local runs read the current branch; a detached HEAD has none. */
  readonly ref?: string
  /** The branch name when `ref` is a branch: `"main"` for `refs/heads/main`. Built events derive it from `ref`. */
  readonly branch?: string
  /** The commit. Local runs use `HEAD`. */
  readonly sha?: string
  /** Local runs only: the working tree has uncommitted changes, so `sha` alone does not describe the files. */
  readonly dirty?: boolean
  /** The source the host checks out. */
  readonly source?: SourceReference
  /** What `source.changes()` compares by default. */
  readonly comparison?: SourceComparison
  /** The provider's own event, for anything the shared fields don't cover. */
  readonly raw: {
    readonly provider: EventProvider
    readonly name?: string
    readonly payload?: unknown
  }
}

/** What started a run: a push, a pull request, a merge-queue check, a manual or local run, a schedule, or another provider event. */
export type Event = Data.TaggedEnum<{
  Push: EventFields & { readonly before?: string }
  PullRequest: EventFields & { readonly number?: number; readonly base?: string; readonly action?: string }
  /**
   * A commit waiting in a merge queue to land on `base`: it has not landed yet, so
   * its `ref` is the queue's ref, never `refs/heads/<base>`. GitHub's `merge_group`.
   */
  MergeQueue: EventFields & { readonly base?: string }
  Dispatch: EventFields
  Schedule: EventFields & { readonly cron?: string; readonly scheduledTime?: number }
  Other: EventFields & { readonly name: string }
}>

/** `Event.Push({...})`, `Event.$is("PullRequest")(event)` and `Event.$match(event, {...})`. */
export const Event = Data.taggedEnum<Event>()

export type EventTag = Event["_tag"]

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown) => typeof value === "string" && value ? value : undefined
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : undefined

/**
 * Builds the event for a provider event name, such as GitHub's `push` or
 * `pull_request`, reading the intent fields from its payload.
 */
export const eventFromName = (
  name: string,
  fields: Omit<EventFields, "raw"> & {
    readonly provider: EventProvider
    readonly payload?: unknown
    /** The provider sent no event name, as in a plain local run; `raw.name` stays empty. */
    readonly unnamed?: boolean
  },
): Event => {
  const { provider, payload, unnamed, ...common } = fields
  const body = record(payload)
  // A GitHub push payload carries the ref when the adapter did not pass one.
  const ref = common.ref ?? text(body.ref)
  const branch = ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined
  const shared = { ...common, ...(ref ? { ref } : {}), ...(branch ? { branch } : {}), raw: { provider, ...(unnamed ? {} : { name }), ...(payload === undefined ? {} : { payload }) } }
  switch (name) {
    case "push": {
      const before = text(body.before)
      return Event.Push({ ...shared, ...(before ? { before } : {}) })
    }
    case "pull_request":
    case "pull_request_target": {
      const pull = record(body.pull_request)
      const number = count(body.number) ?? count(pull.number)
      const base = text(record(pull.base).ref)
      const action = text(body.action)
      return Event.PullRequest({ ...shared, ...(number ? { number } : {}), ...(base ? { base } : {}), ...(action ? { action } : {}) })
    }
    case "merge_group":
    case "merge_queue": {
      // GitHub: { merge_group: { base_ref: "refs/heads/main", head_ref: "refs/heads/gh-readonly-queue/main/pr-1-…" } }
      const group = record(body.merge_group)
      const head = text(group.head_ref)
      const base = text(group.base_ref)?.replace(/^refs\/heads\//, "")
      return Event.MergeQueue({ ...shared, ...(!shared.ref && head ? { ref: head } : {}), ...(base ? { base } : {}) })
    }
    case "workflow_dispatch":
      return Event.Dispatch(shared)
    case "schedule": {
      const cron = text(body.cron) ?? text(body.schedule)
      const scheduledTime = count(body.scheduledTime)
      return Event.Schedule({ ...shared, ...(cron ? { cron } : {}), ...(scheduledTime === undefined ? {} : { scheduledTime }) })
    }
    default:
      return Event.Other({ ...shared, name })
  }
}
