import type { SpanLog } from "@effect-ci/cloudflare";
import type { RunSteps } from "./run-steps.ts";

/** One request's calls (packages/cloudflare/src/spans.ts), as an interface: that package loads only in a Worker. */
export type Calls = Pick<SpanLog, "time">;

/** `target` with each call of a method in a span named after it: `artifacts.info`, never what it was given.
 * `inside`: the methods that answer with another such object. Not for one that is sent to another Worker or Object. */
export const timedCalls = <T extends object>(calls: Calls, name: string, target: T, inside: Readonly<Record<string, string>> = {}): T => new Proxy(target, {
  get(_, key) {
    // An RPC stub answers any name with a method, so it is asked only for what the caller asks, and called on itself.
    const methods = target as Record<PropertyKey, (...given: ReadonlyArray<unknown>) => unknown>;
    const value: unknown = methods[key];
    if (typeof value !== "function") return value;
    // Reads of a repository's objects have no name: one question can be hundreds of them.
    if (typeof key === "symbol" || key === "then" || /^read[A-Z]/.test(key)) return (...given: ReadonlyArray<unknown>) => methods[key]!(...given);
    return async (...given: ReadonlyArray<unknown>) => {
      const answer = await calls.time("worker", `${name}.${key}`, async () => methods[key]!(...given));
      // What a binding answers with is an RPC stub too: a function, not an object.
      return inside[key] && answer && (typeof answer === "object" || typeof answer === "function") ? timedCalls(calls, inside[key], answer) : answer;
    };
  },
});

/** What a push's request did here, for the pusher's `ci profile`, on this host's clock: names and times only. */
export interface RequestCalls { readonly received: number; readonly answered: number; readonly calls: ReturnType<SpanLog["take"]>;
  /** With a push's last line: when its CI ended, the runs it followed with their checks, and what the host said about the push itself. */
  readonly ended?: number; readonly ran?: ReturnType<RunSteps["take"]>; readonly notes?: ReadonlyArray<string>;
  /** Its run waits for a person: how to go on. */
  readonly last?: ReadonlyArray<string>;
  /** An earlier run answered the push, so nothing ran. */
  readonly earlier?: string;
  /** Its commit, when only the commit id changed since. */
  readonly commit?: string }
/** `ci push` asks for them with this header, and reads them in it. Those of the push itself come as its last line, after this word. */
export const callsHeader = "effect-ci-calls";
export const callsLine = "calls ";

/** For the log: when each call started after `from`, and how long it took (ms). A push that follows a long run has only its first. */
export const callLines = (spans: ReturnType<SpanLog["take"]>, from: number): ReadonlyArray<string> =>
  [...spans].sort((a, b) => a.start - b.start).slice(0, 100).map(({ name, start, end }) => `${start - from} +${end - start} ${name}`);
