import { useEffect, useState } from "react";
import type { RunEvent } from "../../src/run-view";

export interface RunEvents { readonly events: ReadonlyArray<RunEvent>; readonly missing?: string; /** The host's clock less this machine's, in ms. */ readonly ahead: number }

const over = (event: RunEvent | undefined) => /^workflow_(completed|errored|terminated)$/.test(event?.type ?? "");
const ends: Readonly<Record<string, string>> = { complete: "workflow_completed", errored: "workflow_errored", terminated: "workflow_terminated" };

/** The run's events as they come, from GET /runs/<id>/events. A live run's stream stays open: the run's last event ends the reading. */
export function useRunEvents(id: string): RunEvents {
  const [state, setState] = useState<RunEvents>({ events: [], ahead: 0 });
  useEffect(() => {
    const stop = new AbortController(), path = `/runs/${encodeURIComponent(id)}`, events: RunEvent[] = [];
    let shown: ReturnType<typeof setTimeout> | undefined, ahead = 0;
    const show = () => { shown ??= setTimeout(() => { shown = undefined; setState({ events: [...events], ahead }); }, 100); };
    /** Reads on from the last event; false: the host has no such run. */
    const read = async () => {
      const cursor = events.at(-1)?.eventId;
      const response = await fetch(`${path}/events${cursor === undefined ? "" : `?cursor=${cursor}`}`, { signal: stop.signal });
      if (response.status === 404) return false;
      const date = Date.parse(response.headers.get("date") ?? "");
      if (Math.abs(date - Date.now()) > 2000) ahead = date - Date.now();
      if (!response.ok || !response.body) return true;
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let rest = ""; !over(events.at(-1));) {
        const { done, value } = await reader.read();
        const lines = (rest + (value ?? "")).split("\n");
        rest = done ? "" : lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as RunEvent;
          if ((event.eventId ?? Infinity) > (events.at(-1)?.eventId ?? -1)) events.push(event);
        }
        show();
        if (done) return true;
      }
      await reader.cancel();
      return true;
    };
    const follow = async () => {
      while (!stop.signal.aborted && !over(events.at(-1))) {
        const found = await read().catch(() => true);
        if (over(events.at(-1)) || stop.signal.aborted) return;
        // The stream ended without the run's end: a stopped run takes its stream with it.
        const response = found ? await fetch(path, { headers: { accept: "application/json" }, signal: stop.signal }).catch(() => undefined) : undefined;
        if (!found || response?.status === 404) return setState({ events: [...events], ahead, missing: "This host has no such run. It keeps a run for a while after its end." });
        const run = response?.ok ? await response.json() as { readonly status: string; readonly error?: RunEvent["error"] | null; readonly output?: unknown } : undefined;
        const type = run && ends[run.status];
        if (type) { events.push({ type, timestamp: events.at(-1)?.timestamp ?? Date.now(), output: run.output, ...(run.error ? { error: run.error } : {}) }); return show(); }
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    };
    void follow();
    return () => { stop.abort(); clearTimeout(shown); };
  }, [id]);
  return state;
}
