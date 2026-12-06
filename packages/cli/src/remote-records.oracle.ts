/**
 * This oracle owns how the CLI reads a remote run's event stream:
 * `remoteRecords(body)` in src/remote-protocol.ts, which turns an NDJSON HTTP
 * body into records.
 *
 * ```ts
 * remoteRecords('{"a":1}\n{"b":"✓"}')   // → {a:1}, {b:"✓"}, however the bytes are chunked
 * remoteRecords('{"a":1}\r\n\r\n')      // → {a:1}: CRLF and blank lines are separators
 * remoteRecords('{"a":1}\n{oops\n')     // → {a:1}, then throws
 * // the consumer breaks after workflow_completed → the body is cancelled and unlocked
 * ```
 *
 * The network may split the body anywhere, including inside a UTF-8 character,
 * and the server's last record need not end with a newline. A record is the
 * JSON text between two newlines; a line that is empty or whitespace is not a
 * record.
 *
 * For every list of JSON records, every choice of separators (`\n`, `\r\n`,
 * blank or whitespace lines), with or without a final newline, and every way to
 * cut the bytes into chunks (empty chunks included), `remoteRecords` yields
 * exactly those records, in order. When a line is not JSON, it yields the
 * records before it and then throws. When the body errors, it yields every
 * record whose line ended before the error, and then throws. For every point
 * where the consumer stops (after any record, at the end, or on an error), the
 * body is released: unlocked, and ended, cancelled or errored, so an early
 * stop after `workflow_completed` does not leave the HTTP response open.
 *
 * The model reads only the history: the records it chose and where the line
 * ends fall. The driver feeds a real `ReadableStream` chunk by chunk and
 * records what the generator yields, whether it threw, and whether the body
 * is still locked afterwards.
 *
 * Limits: records are event-shaped objects (a type, any Unicode text, an
 * integer); a byte-order mark, invalid UTF-8 and records over a few kilobytes
 * are not generated. The CLI's event cursor (dropping replayed `eventId`s on
 * reconnect) lives in src/index.ts and is not driven.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as fc from "fast-check"
import type * as Protocol from "./remote-protocol.ts"

const loadProtocol = (): Promise<typeof Protocol> => import("./remote-protocol.ts")
const LAW = "records survive any chunking"
const RELEASE = "the body is released"

// ---------------------------------------------------------------------------
// History: records, the separator after each, chunk cuts, and how it ends.

const SEPARATORS = ["\n", "\r\n", "\n\n", "\n  \n", "\r\n\t\r\n"] as const
type Separator = typeof SEPARATORS[number]
interface RecordsHistory {
  /** JSON values; `"{oops"` stands for a malformed line. */
  readonly records: ReadonlyArray<{ readonly value: unknown; readonly malformed: boolean }>
  readonly separators: ReadonlyArray<Separator>
  /** Whether the last record is followed by its separator. */
  readonly finalNewline: boolean
  /** Cut points as fractions of the byte length, in thousandths. */
  readonly cuts: ReadonlyArray<number>
  /** Close normally, or error after the last chunk. */
  readonly ending: "close" | "error"
  /** Stop consuming after this many records; null reads to the end. */
  readonly stopAfter: number | null
}

/** One line per record, its separator after it except (maybe) the last. */
const textOf = (h: RecordsHistory) => h.records.map((r, i) => {
  const line = r.malformed ? "{oops" : JSON.stringify(r.value)
  const last = i === h.records.length - 1
  return line + (last && !h.finalNewline ? "" : h.separators[i % h.separators.length]!)
}).join("")

const chunksOf = (h: RecordsHistory): ReadonlyArray<Uint8Array> => {
  const bytes = new TextEncoder().encode(textOf(h))
  const points = [...new Set(h.cuts.map(c => Math.floor(c * bytes.length / 1000)))].sort((a, b) => a - b)
  const chunks: Uint8Array[] = []
  let from = 0
  for (const at of points) { chunks.push(bytes.slice(from, at)); from = at }
  chunks.push(bytes.slice(from))
  return chunks
}

const record = fc.record({
  // Event-shaped records: any Unicode text (astral, combining, U+2028) and any safe integer.
  value: fc.record({
    type: fc.constantFrom("step_started", "log", "workflow_completed"),
    text: fc.string({ unit: "binary", maxLength: 8 }),
    n: fc.integer(),
  }),
  malformed: fc.constantFrom(false, false, false, false, false, false, false, false, false, true),
})
const recordsHistory: fc.Arbitrary<RecordsHistory> = fc.record({
  records: fc.array(record, { maxLength: 6 }),
  separators: fc.array(fc.constantFrom(...SEPARATORS), { minLength: 1, maxLength: 3 }),
  finalNewline: fc.boolean(),
  cuts: fc.array(fc.integer({ min: 0, max: 1000 }), { maxLength: 12 }),
  ending: fc.constantFrom<RecordsHistory["ending"]>("close", "close", "close", "error"),
  stopAfter: fc.option(fc.integer({ min: 1, max: 6 }), { freq: 4 }),
})

// ---------------------------------------------------------------------------
// Model: which records a reader may yield, and whether it throws.

/** `released`: afterwards the body is unlocked and has nothing more to give: ended, cancelled or errored. */
interface Owed { readonly records: ReadonlyArray<unknown>; readonly threw: boolean; readonly released: true }
const owed = (h: RecordsHistory): Owed => {
  const records: unknown[] = []
  for (const [i, r] of h.records.entries()) {
    if (h.stopAfter !== null && records.length === h.stopAfter) return { records, threw: false, released: true }
    const terminated = i < h.records.length - 1 || h.finalNewline
    // An error ends the body before an unterminated last line is complete.
    if (h.ending === "error" && !terminated) return { records, threw: true, released: true }
    if (r.malformed) return { records, threw: true, released: true }
    // JSON's own round trip: -0 becomes 0, as the server would send it.
    records.push(JSON.parse(JSON.stringify(r.value)))
  }
  if (h.stopAfter !== null && records.length === h.stopAfter) return { records, threw: false, released: true }
  return { records, threw: h.ending === "error", released: true }
}

const states = (h: RecordsHistory, expected: Owed) => {
  const reached: string[] = [expected.threw ? "throws" : "completes"]
  const text = new TextEncoder().encode(textOf(h)), chunks = chunksOf(h)
  let offset = 0
  for (const chunk of chunks.slice(0, -1)) {
    offset += chunk.length
    // A cut between a UTF-8 lead byte and its continuation.
    if (offset < text.length && (text[offset]! & 0xc0) === 0x80) reached.push("split character")
  }
  if (chunks.some(c => c.length === 0)) reached.push("empty chunk")
  if (h.records.length && !h.finalNewline) reached.push("no final newline")
  if (h.separators.some(s => s.startsWith("\r"))) reached.push("CRLF")
  if (h.stopAfter !== null && h.stopAfter < h.records.length) reached.push("stops early")
  return [...new Set(reached)]
}

const event = (type: string, text = "", n = 0) => ({ value: { type, text, n }, malformed: false })
const H = (overrides: Partial<RecordsHistory>): RecordsHistory => ({
  records: [event("step_started"), event("log", "✓ passed", 1), event("workflow_completed")],
  separators: ["\n"], finalNewline: true, cuts: [], ending: "close", stopAfter: null, ...overrides,
})
/** The cut (in thousandths) that lands inside the first multi-byte character. */
const insideCheck = () => {
  const bytes = new TextEncoder().encode(textOf(H({})))
  for (let c = 0; c <= 1000; c++) {
    const at = Math.floor(c * bytes.length / 1000)
    if (at < bytes.length && (bytes[at]! & 0xc0) === 0x80) return c
  }
  throw new Error("no multi-byte character")
}

oracleProperty({
  id: "remote-records/stream",
  law: {
    statement: "For every list of JSON records, separators (\\n, \\r\\n, blank or whitespace lines), final newline or not, and cutting of the bytes into chunks, remoteRecords yields exactly those records in order and finishes; at a line that is not JSON it yields the records before it and throws; when the body errors it yields every record whose line ended before the error and throws; and wherever the consumer stops, the body is unlocked and has nothing more to give (ended, cancelled or errored), so the HTTP response is not left open.",
    authority: "src/remote-protocol.ts: \"NDJSON may split anywhere, and its final record need not have a newline.\" remote-protocol.test.ts \"remote stream handles split records, UTF-8, and a final unterminated record\". src/index.ts streamRemoteEvents breaks after workflow_completed, so an early stop must release the HTTP body.",
    limits: "No byte-order mark, invalid UTF-8, or records over a few kilobytes. The event cursor in src/index.ts is not driven.",
  },
  owns: ["src/remote-protocol.ts#remoteRecords"],
  histories: {
    arbitrary: recordsHistory,
    runs: 300, fixedSeeds: [20261205],
    states: ["completes", "throws", "split character", "empty chunk", "no final newline", "CRLF", "stops early"],
    constructed: [
      { name: "split inside ✓", enters: ["completes", "split character"], build: (): RecordsHistory => H({ cuts: [insideCheck()] }) },
      { name: "CRLF and blank lines", enters: ["completes", "CRLF"], build: (): RecordsHistory => H({ separators: ["\r\n\t\r\n", "\n  \n"] }) },
      { name: "no final newline", enters: ["completes", "no final newline"], build: (): RecordsHistory => H({ finalNewline: false, cuts: [500] }) },
      { name: "empty chunks", enters: ["completes", "empty chunk"], build: (): RecordsHistory => H({ cuts: [0, 0, 1000] }) },
      { name: "stop after workflow_completed", enters: ["completes", "stops early"], build: (): RecordsHistory =>
        H({ records: [...H({}).records, event("log", "late", 2)], stopAfter: 3 }) },
      { name: "a malformed line", enters: ["throws"], build: (): RecordsHistory =>
        H({ records: [H({}).records[0]!, { value: { type: "log", text: "", n: 0 }, malformed: true }, H({}).records[2]!] }) },
      { name: "the body errors mid-line", enters: ["throws", "no final newline"], build: (): RecordsHistory => H({ finalNewline: false, ending: "error" }) },
    ],
  },
  model: h => owed(h),
  reached: (h, _trace, expected) => states(h, expected as Owed),
  driver: async (h, observe) => {
    const chunks = chunksOf(h)
    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(chunks[index++]!)
        else if (h.ending === "error") controller.error(new Error("connection reset"))
        else controller.close()
      },
    })
    // A reader that keeps reading after the end would spin without yielding to timers: cap it, so it shows as an error.
    const open = body.getReader.bind(body)
    Object.assign(body, { getReader: () => {
      const reader = open(), read = reader.read.bind(reader)
      let afterEnd = 0
      return Object.assign(reader, { read: async () => {
        const chunk = await read()
        if (chunk.done && ++afterEnd > 100) throw new Error("read 100 times after the end")
        return chunk
      } })
    } })
    const records: unknown[] = []
    let threw = false
    const protocol = await loadProtocol().catch(() => undefined)
    if (!protocol) return observe("records", "the module failed to load")
    const consume = async () => {
      try {
        for await (const record of protocol.remoteRecords(body)) {
          records.push(record)
          if (records.length === h.stopAfter) break
        }
      } catch { threw = true }
      return "done"
    }
    // A reader that never finishes is an observation, not a test timeout.
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([consume(), new Promise<string>(resolve => { timer = setTimeout(() => resolve("hangs"), 2000) })])
    clearTimeout(timer)
    observe("records", outcome === "hangs" ? "hangs" : records)
    observe("threw", threw)
    // Released: unlocked, and a fresh reader gets nothing more (closed, cancelled or errored).
    observe("released", body.locked ? false : await body.getReader().read().then(chunk => chunk.done, () => true))
  },
  check: (_h, trace: ReadonlyArray<Observation>, expected) => {
    const e = expected as Owed, seen = (c: string) => trace.find(o => o.checkpoint === c)?.value
    return differs("records", LAW, seen("records"), e.records) ?? differs("threw", LAW, seen("threw"), e.threw) ??
      differs("released", RELEASE, seen("released"), e.released) ?? pass
  },
  calibrations: [
    { name: "drops the unterminated last record", law: LAW, history: { constructed: "no final newline" },
      corrupt: trace => trace.map(o => o.checkpoint === "records" ? { ...o, value: (o.value as unknown[]).slice(0, -1) } : o) },
    { name: "keeps the lock after an early stop", law: RELEASE, history: { constructed: "stop after workflow_completed" },
      corrupt: trace => trace.map(o => o.checkpoint === "released" ? { ...o, value: false } : o) },
  ],
})
