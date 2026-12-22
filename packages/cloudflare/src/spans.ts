import { layer } from "@effect/platform-cloudflare/CloudflareTracer"
import * as Effect from "effect/Effect"
import type { MachineFacts } from "./machine-facts.ts"
import type { TimedSpan, Where } from "./setup-times.ts"

/** What a span may say besides its name and whether it passed: ids and names, never a command, its output, an address or a token. */
export interface SpanAttributes {
  /** The commit: what a push's queue run and main's own run of it share. It grants nothing. */
  readonly "ci.commit"?: string
  readonly "ci.run"?: string
  readonly "ci.step"?: string
  readonly "ci.where"?: Where
}
const machineAttributes = (facts: MachineFacts | undefined) =>
  Object.fromEntries(Object.entries(facts ?? {}).map(([name, value]) => [`ci.machine.${name}`, value]))

/** Runs `work` in a span of Cloudflare's own trace, for a host that turns `observability.traces` on. Ours doesn't:
 * Cloudflare then also records the full address of every fetch, and a secret for a webhook sits in its path (secret-proxy.ts). The only way the host opens one: `Effect.withSpan`
 * alone writes a failure's message and stack into the trace, and those can hold a command's output.
 * So the tracer never sees the error, only that there was one. */
export const span = async <A>(name: string, attributes: SpanAttributes, work: () => Promise<A>, machine: (value: A) => MachineFacts | undefined = () => undefined): Promise<A> => {
  let outcome: { readonly value: A } | { readonly error: unknown } | undefined
  await Effect.runPromise(Effect.promise(async () => {
    try { outcome = { value: await work() } } catch (error) { outcome = { error } }
  }).pipe(
    Effect.andThen(() => Effect.annotateCurrentSpan(outcome && "value" in outcome
      ? { "ci.outcome": "passed", ...machineAttributes(machine(outcome.value)) } : { "ci.outcome": "failed" })),
    Effect.withSpan(name, { attributes: { ...attributes } }),
    Effect.provide(layer),
  ))
  if ("error" in outcome!) throw outcome.error
  return outcome!.value
}

/** The operations a Container's Object did, until a Workflow step takes them. */
export class SpanLog {
  private spans: TimedSpan[] = []
  attributes: SpanAttributes = {}

  add(...spans: ReadonlyArray<TimedSpan>): void { this.spans.push(...spans) }

  /** `from`: what it had to wait for first ended then (a command sent to a machine that is still starting). */
  async time<A>(where: Where, name: string, work: () => Promise<A>, from: () => number | undefined = () => undefined): Promise<A> {
    const asked = Date.now()
    try { return await span(name, { ...this.attributes, "ci.where": where }, work) }
    finally {
      const end = Date.now()
      this.add({ name, where, start: Math.min(end, Math.max(asked, from() ?? 0)), end })
    }
  }

  /** Asks a machine that just started what it is. */
  async measure(facts: () => Promise<MachineFacts | undefined>): Promise<void> {
    const start = Date.now()
    const machine = await span("measure the machine", { ...this.attributes, "ci.where": "exec" }, facts, found => found).catch(() => undefined)
    this.add({ name: "measure the machine", where: "exec", start, end: Date.now(), ...(machine ? { machine } : {}) })
  }

  take(): ReadonlyArray<TimedSpan> { return this.spans.splice(0) }
}

type Steps = Record<"do" | "sleep" | "sleepUntil" | "waitForEvent", (name: string, ...rest: ReadonlyArray<unknown>) => unknown>
/** Workflow steps with a span for each one that really runs: opened inside the step, so a replay
 * after a wait or a restart, which only reads the step's result, opens none. */
export const spanSteps = <Step>(step: Step, attributes: SpanAttributes): Step => {
  // WorkflowStep is an RPC stub: call its methods directly, never via .call/.apply.
  const steps = step as unknown as Steps
  return {
    do: (name: string, ...rest: ReadonlyArray<unknown>) => steps.do(name, ...rest.map(given => typeof given === "function"
      ? (...args: ReadonlyArray<unknown>) => span(`step.do: ${name}`, { ...attributes, "ci.where": "step.do" }, async () => given(...args) as unknown) : given)),
    sleep: (name: string, ...rest: ReadonlyArray<unknown>) => steps.sleep(name, ...rest),
    sleepUntil: (name: string, ...rest: ReadonlyArray<unknown>) => steps.sleepUntil(name, ...rest),
    waitForEvent: (name: string, ...rest: ReadonlyArray<unknown>) => steps.waitForEvent(name, ...rest),
  } as unknown as Step
}
