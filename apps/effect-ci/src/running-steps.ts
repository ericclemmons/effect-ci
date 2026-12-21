import { seconds, slowAfter } from "@effect-ci/cloudflare/stall";

/** Usual times of a repository's commands, by `["<step>",<which of its commands>]` (host-object.ts). */
export type UsualTimes = Readonly<Record<string, number>>;

/** What a push's runs are doing now, from their events: "still running" names it, and a step that
 * takes longer than usual gets one line. It keeps running: slow alone never stops one (stall.ts). */
export const runningSteps = (now = () => Date.now()) => {
  const steps = new Map<string, { readonly step: string; readonly since: number; readonly usual?: number; readonly late?: ReturnType<typeof setTimeout> }>();
  const end = (id: string) => { clearTimeout(steps.get(id)?.late); steps.delete(id); };
  return {
    /** One event of a run: a command launched, or its result came. */
    seen(run: string, event: { readonly type?: string; readonly stepName?: unknown; readonly timestamp?: unknown }, usual: UsualTimes, say: (line: string) => void) {
      const [, key, phase] = typeof event.stepName === "string" ? event.stepName.match(/^command:(\[".*",\d+\])(?:#\d+)?(?::before:\d+)?:(launch|result)-\d+$/) ?? [] : [];
      if (!key) return;
      const id = `${run}\n${key}`;
      if (phase === "result") { if (event.type !== "wait_started") end(id); return; }
      if (event.type !== "step_started") return;
      let step: string;
      try { step = String((JSON.parse(key) as unknown[])[0]); } catch { return; }
      end(id);
      const since = typeof event.timestamp === "number" ? event.timestamp : now();
      const expected = usual[key];
      // At least a moment: a run followed late tells its past at once, results after launches.
      const late = expected === undefined ? undefined
        : setTimeout(() => say(`${step}: ${seconds(now() - since)}, usually ${seconds(expected)}; still running`), Math.max(500, since + slowAfter(expected) - now()));
      steps.set(id, { step, since, ...(expected === undefined ? {} : { usual: expected }), ...(late ? { late } : {}) });
    },
    /** The run ended, or this push stopped following it. */
    end(run: string) { for (const id of [...steps.keys()]) if (id.startsWith(`${run}\n`)) end(id); },
    /** Longest running first. */
    describe: (): string => {
      const all = [...steps.values()].sort((a, b) => a.since - b.since);
      return [...all.slice(0, 4).map(({ step, since, usual }) => `${step} ${seconds(now() - since)}${usual === undefined ? "" : ` (usually ${seconds(usual)})`}`),
        ...(all.length > 4 ? [`${all.length - 4} more`] : [])].join(", ");
    },
  };
};
export type RunningSteps = ReturnType<typeof runningSteps>;
