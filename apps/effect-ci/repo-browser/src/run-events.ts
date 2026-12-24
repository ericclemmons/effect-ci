import { useCallback, useEffect, useRef, useState } from "react";
import type { RunEvent } from "../../src/run-view";

export interface RunEvents { readonly events: ReadonlyArray<RunEvent>; readonly missing?: string; /** The host's clock less this machine's, in ms. */ readonly ahead: number }

const over = (event: RunEvent | undefined) => /^workflow_(completed|errored|terminated)$/.test(event?.type ?? "");
const ends: Readonly<Record<string, string>> = { complete: "workflow_completed", errored: "workflow_errored", terminated: "workflow_terminated" };

const pause = (ms: number) => new Promise<undefined>(resolve => setTimeout(resolve, ms, undefined));

/** The run's events as they come, from GET /runs/<id>/events. A live run's stream stays open: the run's last event ends the reading.
 * A stream can also go silent for good, without closing: the host was updated, or the run ended and its stream never said so. So once
 * after its last news the page asks how the run is, and a stream silent for a minute (then two, four …) is replaced by a new one.
 * `refresh` replaces it now; it resolves once the new one had time to say what the page missed. */
export function useRunEvents(id: string): RunEvents & { readonly refresh: () => Promise<void> } {
  const [state, setState] = useState<RunEvents>({ events: [], ahead: 0 }), replace = useRef(() => {});
  useEffect(() => {
    const stop = new AbortController(), path = `/runs/${encodeURIComponent(id)}`, events: RunEvent[] = [];
    let shown: ReturnType<typeof setTimeout> | undefined, ahead = 0, silence = 60_000, ended = false, heard = Date.now();
    const show = () => { shown ??= setTimeout(() => { shown = undefined; setState({ events: [...events], ahead }); }, 100); };
    /** The run's end, as its status says it: undefined while it goes on, null when the host has no such run. */
    const ask = async (): Promise<RunEvent | null | undefined> => {
      const response = await fetch(path, { headers: { accept: "application/json" }, signal: stop.signal }).catch(() => undefined);
      if (response?.status === 404) return null;
      const run = response?.ok ? await response.json() as { readonly status: string; readonly error?: RunEvent["error"] | null; readonly output?: unknown } : undefined;
      const type = run && ends[run.status];
      return type ? { type, timestamp: events.at(-1)?.timestamp ?? Date.now(), output: run.output, ...(run.error ? { error: run.error } : {}) } : undefined;
    };
    /** Reads on from the last event, until the stream ends or is replaced. False: the host has no such run. */
    const read = async (request: AbortSignal) => {
      const cursor = events.at(-1)?.eventId;
      const response = await Promise.race([fetch(`${path}/events${cursor === undefined ? "" : `?cursor=${cursor}`}`, { signal: request }), pause(10_000)]);
      if (!response) return true;
      if (response.status === 404) return false;
      const date = Date.parse(response.headers.get("date") ?? "");
      if (Math.abs(date - Date.now()) > 2000) ahead = date - Date.now();
      if (!response.ok || !response.body) return true;
      const opened = Date.now(), reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      // A new stream's first event can take a few seconds.
      let next = reader.read(), rest = "", quiet = 10_000;
      while (!over(events.at(-1))) {
        const chunk = await Promise.race([next, pause(quiet)]);
        if (!chunk) {
          if (quiet === silence) { silence *= 2; replace.current(); return true; }
          quiet = silence;
          const end = await ask();
          if (end === null) return false;
          if (!end) continue;
          // Without its first event, an end would say "Passed" with no steps: this stream gets 10 seconds more, then a new one is tried.
          if (!events.length) { if (Date.now() - opened > 15_000) return true; quiet = 10_000; continue; }
          // An old stream may have missed the events before the end: a new one has them.
          if (ended || Date.now() - opened < 20_000) { events.push(end); show(); }
          ended = true;
          replace.current();
          return true;
        }
        const lines = (rest + (chunk.value ?? "")).split("\n");
        rest = chunk.done ? "" : lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as RunEvent;
          if ((event.eventId ?? Infinity) > (events.at(-1)?.eventId ?? -1)) events.push(event);
        }
        show();
        if (chunk.done) return true;
        heard = Date.now();
        silence = 60_000;
        quiet = 2000;
        next = reader.read();
      }
      await reader.cancel();
      return true;
    };
    const follow = async () => {
      for (let tries = 1; !stop.signal.aborted && !over(events.at(-1)); tries++) {
        const request = new AbortController(), replaced = new Promise<void>(resolve => { replace.current = () => { resolve(); request.abort(); }; });
        const found = await read(AbortSignal.any([stop.signal, request.signal])).catch(() => true);
        if (over(events.at(-1)) || stop.signal.aborted) return;
        if (request.signal.aborted) continue;
        request.abort();
        // The stream ended without the run's end: a stopped run takes its stream with it.
        const end = found ? await ask() : null;
        // Its steps come first: a request that failed or took too long is made again. A stopped run may have none left to tell.
        if (end && (events.length || tries > 2)) { events.push(end); return show(); }
        if (end === null) return setState({ events: [...events], ahead, missing: "This host has no such run. It keeps a run for a while after its end." });
        await Promise.race([replaced, pause(3000)]);
      }
    };
    // Whoever comes back to the page sees how the run is now.
    const back = () => { if (!document.hidden && Date.now() - heard > 30_000) { heard = Date.now(); replace.current(); } };
    document.addEventListener("visibilitychange", back);
    void follow();
    return () => { stop.abort(); clearTimeout(shown); document.removeEventListener("visibilitychange", back); };
  }, [id]);
  const refresh = useCallback(async () => { replace.current(); await pause(2000); }, []);
  return { ...state, refresh };
}
