import * as CIInternal from "@effect-ci/ci/internal"
import { parseEvents, type RunEvent } from "./profile.ts"

/** The questions a run asked so far, and those that still wait. A run's event stream says what happened, then stays open:
 * once it is quiet, that was all. Its first event may take a few seconds. */
export const questionsOf = async (url: string, headers: () => Promise<HeadersInit>, quietMs = 1000, firstMs = 10_000) => {
  const response = await fetch(url, { headers: await headers(), redirect: "error", signal: AbortSignal.timeout(30_000) })
  if (!response.ok || !response.body) throw new Error(`Could not read the run's questions (${response.status}); nothing was answered`)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader(), events: RunEvent[] = []
  for (let buffer = ""; ;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = await Promise.race([reader.read(), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), events.length ? quietMs : firstMs) })])
    clearTimeout(timer)
    const lines = `${buffer}${next?.value ?? ""}`.split("\n")
    buffer = !next || next.done ? "" : lines.pop()!
    events.push(...parseEvents(lines.join("\n")))
    if (!next || next.done || events.some(({ type }) => /^workflow_(completed|errored|terminated)$/.test(type))) break
  }
  void reader.cancel().catch(() => undefined)
  const questions = CIInternal.runQuestions(events), ended = events.some(({ type }) => /^workflow_(completed|errored|terminated)$/.test(type))
  return { questions, waiting: ended ? [] : questions.filter(({ answeredAt }) => answeredAt === undefined) }
}
