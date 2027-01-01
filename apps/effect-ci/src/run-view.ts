/** What the run page shows of a run (repo-browser/src/run-page.tsx), read from the run's own events. It runs in the
 * browser, so it needs nothing of the host's. Everything here is text of the pushed repository: the page escapes it. */
import { answerCommand, closedQuestions, hostUpdated, shellWord, updatedActor } from "@effect-ci/ci/answer-command";
import { namesFailure } from "@effect-ci/ci/command-diagnostics";
import { errorLines, firstError } from "./failure-lines.ts";
import { answeredOf, checkEndOf, pushApprovalOf, type CheckEnd, type PushApproval, type RunEvent as Event } from "./run-events.ts";
import { hostSteps, RunSteps, whyRan, type HostStep } from "./run-steps.ts";
import { supersededBy } from "./superseded.ts";

export interface RunEvent extends Event { readonly eventId?: number; readonly timestamp?: number; readonly params?: unknown; readonly eventType?: string }

/** A part of a step's time, in ms on the host's clock. */
export interface StepPart { readonly name: string; readonly code?: true; readonly failed?: true; /** For a person. */ readonly waiting?: true; readonly start: number; readonly end: number }

export interface StepView {
  readonly id: string;
  readonly status: HostStep["status"];
  readonly optional?: true;
  readonly start?: number;
  /** Absent while it runs. */
  readonly end?: number;
  /** Why it ran, was reused, or didn't run. */
  readonly why?: string;
  /** The commit whose pass it reuses, when `why` ends with it. */
  readonly commit?: string;
  /** What its commands ran on. */
  readonly machine?: string;
  readonly parts: ReadonlyArray<StepPart>;
  /** What a Turborepo or Vite+ step ran inside it. */
  readonly tasks: ReadonlyArray<string>;
  /** The lines of a failed step's output that say why: all the host keeps of a step's output. */
  readonly output?: ReadonlyArray<string>;
  /** The one of them that says most, and which it is. */
  readonly error?: string;
  readonly errorAt?: number;
  readonly notes: ReadonlyArray<string>;
  /** No check of the project's: nothing runs it here. */
  readonly image?: true;
  /** What runs it here: `ci run build`. */
  readonly command: string;
}

/** What broke, for the top of the page: `where` it is and the line of `code`, when the step's output says. Steps that found the same one share it. */
export interface RunError { readonly steps: ReadonlyArray<string>; readonly where?: string; readonly message: string; readonly code?: string }

/** What the run asked a person. */
export interface RunQuestion extends PushApproval {
  /** When the run asked. */
  readonly askedAt: number;
  /** When its answer came. Without one it waits, unless the run is over. */
  readonly answeredAt?: number;
  /** `Approved by ada@example.com`. */
  readonly answer?: string;
  /** The host was updated since: nobody can answer it, and the run can run again. */
  readonly closed?: true;
}

export interface RunView {
  readonly state: "starting" | "running" | "waiting" | "passed" | "failed" | "superseded" | "stopped";
  /** The page's headline: what failed, or how the run went. */
  readonly title: string;
  readonly repo?: string;
  readonly commit?: string;
  readonly branch?: string;
  /** It ran in the merge queue of `branch`. A failure keeps it off; a pass lands it only when its turn comes, which its events don't say. */
  readonly queue?: true;
  /** The newer commit whose run has its checks. */
  readonly newer?: string;
  /** Something in it goes on, also after a step failed: the clock runs. */
  readonly live: boolean;
  /** It ended: nothing waits for an answer any more. */
  readonly over: boolean;
  readonly start?: number;
  /** Its end, or while it runs the time to draw it up to. */
  readonly until: number;
  /** What the host did before the first step, and until when: from the run's own first event. */
  readonly lead?: { readonly name: string; readonly end: number };
  readonly steps: ReadonlyArray<StepView>;
  readonly errors: ReadonlyArray<RunError>;
  readonly questions: ReadonlyArray<RunQuestion>;
}

const list = (names: ReadonlyArray<string>) =>
  names.length < 2 ? names.join("") : names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const place = /^((?:file:\/\/|\.\/)?\/?(?:[\w@.+-]+\/)*[\w@.+-]+\.[A-Za-z]\w*)(?:\((\d+),(\d+)\)|:(\d+)(?::(\d+))?)[:\s]*(?:-\s*)?(?:error\s+)?/;
/** `firstError` trims the line it picks, and cuts a long one. */
const lineOf = (lines: ReadonlyArray<string>, error: string) => lines.findIndex(line => line.trim().slice(0, 200) === error.trim().slice(0, 200));
const relative = (path: string) => path.replace(/^file:\/\//, "").replace(/^(?:\/workspace\/repository|\.)\//, "");

/** `src/port.ts(1,14): error TS2322: …` is `src/port.ts:1:14` and its message; an exception is where the project threw it. */
export const placed = (line: string, lines: ReadonlyArray<string> = []): Omit<RunError, "steps"> => {
  const [all, path, ...at] = place.exec(line) ?? [];
  // What a tool prints right below it: where it is, in a box or a stack, and the line itself.
  const own = lineOf(lines, line), below = own < 0 ? [] : lines.slice(own + 1, own + 9);
  const code = below.map(line => /^\s*\d+ [│|] .*\S/.exec(line)?.[0].trim()).find(Boolean), more = code ? { code } : {};
  if (all && path && all.length < line.length) return { where: [relative(path), ...at.filter(Boolean)].join(":"), message: line.slice(all.length), ...more };
  const [, from] = below.map(line => /^\s+[╭,]-?─?\[([^\s\]]+:\d+:\d+)\]/.exec(line) ?? /^\s+at .*?((?:file:\/\/)?\/workspace\/repository\/(?!.*node_modules)[^\s()]+:\d+:\d+)\)?$/.exec(line)).find(Boolean) ?? [];
  return { ...(from ? { where: relative(from) } : {}), message: line.trim().replace(/^[×✗✖●] /, "").replace(/^(?:Uncaught )?error: /i, ""), ...more };
};

/** Steps that failed at the same place found the same thing: once is enough, in the fewest words. */
const together = (errors: ReadonlyArray<RunError>): ReadonlyArray<RunError> => {
  const found = new Map<string, RunError>();
  for (const error of errors) {
    const key = error.where ?? `${error.steps} ${error.message}`, same = found.get(key), code = same?.code ?? error.code;
    found.set(key, !same ? error : { ...(same.message.length <= error.message.length ? same : error), steps: [...same.steps, ...error.steps], ...(code ? { code } : {}) });
  }
  return [...found.values()];
};

/** A failed step's lines in the order they came: its output, which begins with its command, then its errors. A host keeps the errors first. */
const inOrder = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const at = lines.findIndex(line => /^▸ .* {2}\$ /.test(line)), all = at < 0 ? lines : [lines[at]!.replace(/^▸ .*? {2}\$ /, "$ "), ...lines.slice(at + 1), ...lines.slice(0, at)];
  const own = all.filter(line => !/^Error \[CI_\w+\]: Command failed/.test(line) && !/^effect-ci: .* hidden from this step/.test(line));
  return own.some(line => !line.startsWith("$ ")) ? own : all;
};

const reusedWhy = (why: string | undefined) => {
  switch (why) {
    case "same commit": return "this commit passed already";
    case "only the commit id changed": return "only the commit id changed since";
    case "inputs unchanged": return "nothing it read changed since";
    case "previously approved": return "already approved, and nothing it read changed since";
    default: return why ?? "nothing it read changed";
  }
};

/** A failure says its target, quoted; a step whose name is no word is run by it. */
const commandOf = (id: string, end: CheckEnd | undefined) => `ci run ${end?.failure?.target ?? (shellWord(id) === id ? id : `--step ${shellWord(id)}`)}`;

const partsOf = (step: HostStep, end: CheckEnd | undefined, until: number, asked: ReadonlyArray<{ readonly start: number; readonly end?: number }>): ReadonlyArray<StepPart> => {
  if (step.start === undefined) return [];
  const stop = step.end ?? until, install = end?.spans?.find(span => (span as { install?: true }).install);
  const own = Math.min(stop, Math.max(step.start, asked.at(-1)?.end ?? 0, install?.end ?? step.own ?? stop));
  // `:` is the install of an image that has everything already.
  const installed = install && install.name !== ":" && end?.dependencies !== "ready" ? { ...install, start: Math.min(own, Math.max(step.start, install.start)) } : undefined;
  // A question stops its step: before the answer it was getting ready, after it starts again.
  const ready: Array<StepPart> = [];
  let at = step.start;
  for (const { start, end = until } of asked) { ready.push({ name: "before it asked", start: at, end: start }, { name: "wait for the answer", waiting: true, start, end }); at = end; }
  return [
    ...ready,
    { name: step.waitMs && step.waitMs >= 1000 ? "wait for a machine, start it" : "start machine", start: at, end: Math.max(at, installed?.start ?? own) },
    ...(installed ? [{ name: installed.name.replace(/^\$ /, ""), code: true as const, start: installed.start, end: own }] : []),
    ...(own < stop ? [{ name: commandOf(step.id, end), code: true as const, ...(step.status === "failed" ? { failed: true as const } : {}), start: own, end: stop }] : []),
  ].filter(({ start, end }) => end > start);
};

const tasksOf = (end: CheckEnd | undefined) => (end?.spans ?? []).flatMap(({ task, start, end }) => task ? [{ ...task, start, took: end - start }] : []).sort((a, b) => a.start - b.start)
  .map(({ id, result, took }) => `${{ passed: "✓", failed: "✗", reused: "⚡", "not run": "–" }[result]} ${id} ${result === "not run" ? "not run" : result === "reused" ? "reused" : `${(took / 1000).toFixed(1)} s`}`);

const stepView = (step: HostStep, end: CheckEnd | undefined, until: number, asked: Parameters<typeof partsOf>[3]): StepView => {
  if (step.image) return { id: step.id, status: step.status, image: true, start: step.start!, ...(step.end === undefined ? {} : { end: step.end }), tasks: [], notes: [], command: "",
    parts: step.image.stages.map(({ name, start, end = until }, index, all) => ({ name, start, end, ...(step.status === "failed" && index === all.length - 1 ? { failed: true as const } : {}) })) };
  const notes = end?.notes ?? [], ran = step.because && step.status !== "reused" ? whyRan(step.because) : undefined;
  const why = step.status === "reused" ? reusedWhy(end?.why)
    : step.status === "skipped" ? `${step.waitsFor} failed`
    : step.status === "cancelled" ? step.why
    : step.rejected ? end?.rejected : step.status === "waiting" ? "waits for a person's answer" : ran;
  const output = end?.failure ? inOrder(end.failure.lines) : undefined;
  const error = output && (firstError(output) ?? output.find(line => namesFailure(line)) ?? output.at(-1) ?? "It printed nothing.");
  return { id: step.id, status: step.status, ...(end?.optional ? { optional: true as const } : {}),
    ...(step.start === undefined ? {} : { start: step.start }), ...(step.end === undefined ? {} : { end: step.end }),
    ...(why ? { why } : {}), ...(step.commit && why?.endsWith("since") ? { commit: step.commit } : {}), ...(step.machine ? { machine: step.machine } : {}), parts: partsOf(step, end, until, asked), tasks: tasksOf(end),
    ...(output ? { output, error: error!, errorAt: lineOf(output, error!) } : {}),
    notes, command: commandOf(step.id, end) };
};

const text = (value: unknown) => typeof value === "string" && value ? value : undefined;

/** A failed run's own error, without the host's command: it says more than people need. */
const runError = (message: string): string => {
  const lines = errorLines(message), script = lines.findIndex(line => /--format=text$/.test(line));
  const said = lines[0]?.startsWith("Command failed (") && script >= 0 ? lines.slice(script + 1) : lines;
  return firstError(said) ?? said[0] ?? "The run failed.";
};

/** Before the first step, Cloudflare starts the run, and the host reads the plan (or makes one) and sees which steps run or are reused. */
const leadOf = (events: ReadonlyArray<RunEvent>, start: number, end: number): RunView["lead"] => {
  if (end - start < 100) return undefined;
  const planned = events.some(({ stepName, timestamp = Infinity }) => timestamp <= end && typeof stepName === "string" && /"(?:project workflow|planned checks)"/.test(stepName));
  return { name: planned ? "start the run, plan" : "start the run", end };
};

/** `now` ends what still runs. `origin` is the host's own address, `release` what it runs now. */
export const runView = (id: string, events: ReadonlyArray<RunEvent>, now: number, origin = "https://host.invalid", release?: string): RunView => {
  const folded = new RunSteps(), ends = new Map<string, CheckEnd>(), questions = new Map<string, RunQuestion>();
  let params: Record<string, unknown> = {}, last: RunEvent | undefined, start: number | undefined;
  for (const event of events) {
    if (typeof event.timestamp === "number") start = Math.min(start ?? event.timestamp, event.timestamp);
    if (event.type === "workflow_started" && event.params && typeof event.params === "object") params = event.params as Record<string, unknown>;
    if (/^workflow_(completed|errored|terminated)$/.test(event.type ?? "")) last = event;
    folded.saw(id, event as Parameters<RunSteps["saw"]>[1]);
    const end = checkEndOf(event);
    if (end) ends.set(end.check, end);
    const asked = pushApprovalOf(event, `${origin}/runs/${id}`), stepName = typeof event.stepName === "string" ? event.stepName : "";
    if (asked) questions.set(stepName.replace(/^.*approval:request:|-\d+$/g, ""), { ...asked, askedAt: event.timestamp ?? now });
    const answered = answeredOf(event);
    if (answered) for (const [name, known] of questions) if (known.requestId === answered.requestId)
      questions.set(name, { ...known, answeredAt: known.answeredAt ?? event.timestamp ?? now, answer: `${answered.decision === "approved" ? "Approved" : "Rejected"} by ${answered.actor}` });
    const [, question] = /^(?:(?!approval:)[^:["]+:)?approval:(?!request:)(.+?)(?: \(wait \d+\))?-\d+$/.exec(stepName) ?? [], known = question === undefined ? undefined : questions.get(question);
    if (known && question !== undefined) {
      const { answeredAt: _, ...open } = known;
      // Something unclear ends a wait too: then another one starts, and it is open again.
      if (event.type === "wait_started") questions.set(question, open);
      if (event.type === "wait_completed") questions.set(question, { ...open, answeredAt: event.timestamp ?? now });
    }
  }
  // While it only waits for a person nothing happens: its last event ends the picture, however long ago.
  const over = last !== undefined, waits = !over && folded.waiting(id).length > 0, newest = events.at(-1)?.timestamp ?? now;
  const until = last?.timestamp ?? (waits ? newest : Math.max(now, newest));
  const steps = folded.take().steps.map(step => stepView(step, ends.get(step.id), until,
    [...questions.values()].flatMap(({ stepId, askedAt, answeredAt }) => stepId === step.id ? [{ start: askedAt, ...(answeredAt === undefined ? {} : { end: answeredAt }) }] : [])));
  const failed = steps.filter(step => step.status === "failed" && !step.optional && !step.image), noImage = steps.some(step => step.image && step.status === "failed");
  // The run's own word on each check, as the lists read it (commit-checks.ts).
  const nodes = (last?.output as { readonly nodes?: ReadonlyArray<{ readonly id?: unknown; readonly status?: unknown; readonly optional?: unknown; readonly replacedBy?: { readonly commit?: string } }> } | undefined)?.nodes ?? [];
  const names = failed.length ? failed.map(({ id }) => id)
    : nodes.flatMap(({ id, status, optional, replacedBy }) => optional !== true && !replacedBy && /^(?:errored|failed|terminated)$/.test(String(status)) ? [String(id)] : []);
  const first = Math.min(until, ...steps.flatMap(step => step.start ?? [])), lead = start === undefined ? undefined : leadOf(events, start, first);
  const newer = last?.type === "workflow_errored" ? supersededBy(last.error?.message)
    : nodes.find(node => node.replacedBy)?.replacedBy?.commit;
  const broke = last?.type === "workflow_errored" && !newer;
  const state = !events.length ? "starting" : last?.type === "workflow_terminated" ? "stopped" : names.length || broke ? "failed" : over && newer ? "superseded" : over ? "passed"
    : waits ? "waiting" : "running";
  const message = typeof last?.error?.message === "string" ? last.error.message : undefined;
  // It ended for that, or it will once anything wakes it.
  const updated = message?.includes(hostUpdated) || message?.includes(updatedActor);
  for (const question of closedQuestions([...questions.values()], release)) for (const [name, known] of questions) if (known === question && (updated || !over)) {
    const { answeredAt: _, ...open } = known;
    questions.set(name, { ...open, closed: true });
  }
  const waiting = [...questions.values()].filter(({ answeredAt }) => answeredAt === undefined);
  const checks = steps.filter(({ image }) => !image), reused = checks.filter(({ status }) => status === "reused").length;
  const rejected = failed.length > 0 && failed.every(({ id }) => ends.get(id)?.rejected);
  const title = state === "failed" ? names.length ? `${list(names)} ${rejected ? "rejected" : "failed"}` : message?.includes(hostUpdated) ? "Ended: the host was updated" : noImage ? "The new image wasn't built" : "The run failed"
    : state === "stopped" ? "Stopped" : state === "superseded" ? "A newer commit took over"
    : state === "waiting" ? `Waiting: ${waiting[0]?.title ?? "for a person"}`
    : state === "passed" ? checks.length && reused === checks.length ? "Passed, all of it reused" : reused * 2 > checks.length ? "Passed, mostly reused" : "Passed"
    : state === "running" ? "Running" : "Starting";
  const errors: ReadonlyArray<RunError> = failed.length ? failed.flatMap(({ id, error, output, why }) => error ? [{ steps: [id], ...placed(error, output) }] : why ? [{ steps: [id], message: why }] : [])
    : broke && message && !message.includes(hostUpdated) ? [{ steps: [], ...placed(runError(message)) }] : [];
  const queue = (params.queue as { readonly base?: unknown } | undefined)?.base, ref = text(params.ref);
  const branch = text(queue) ?? ref?.replace(/^refs\/heads\//, ""), repo = /\/([^/]+?)(?:\.git)?$/.exec(text(params.repository) ?? "")?.[1], commit = text(params.revision);
  return { state, title, over, live: events.length > 0 && !over && !waits, ...(repo ? { repo } : {}), ...(commit ? { commit } : {}), ...(branch ? { branch } : {}), ...(text(queue) ? { queue: true } : {}), ...(newer ? { newer } : {}),
    ...(start === undefined ? {} : { start }), until, ...(lead ? { lead } : {}), steps, errors: together(errors), questions: [...questions.values()] };
};

/** The checks of main's commit that aren't in main's own run, as they passed in another one, and that run. `checks` is what `GET /api/checks` says of the commit. */
export const passedElsewhere = (id: string, { steps }: Pick<RunView, "steps">, checks: { readonly run: string; readonly status: string; readonly checks: ReadonlyArray<{ readonly name: string; readonly status: string }> } | undefined): { readonly run: string; readonly names: string } | undefined => {
  if (!id.startsWith("artifacts-landed-") || !checks || checks.run === id || checks.status !== "passed") return undefined;
  const names = checks.checks.flatMap(({ name, status }) => status === "passed" && !hostSteps.has(name) && !steps.some(step => step.id === name) ? [name] : []);
  return names.length ? { run: checks.run, names: list(names) } : undefined;
};

/** The command that answers a question, as a push prints it (`questionCode` in packages/ci/src/internal.ts). */
export const answerLine = async (id: string, { commit = "", branch, queue }: Pick<RunView, "commit" | "branch" | "queue">, { requestId }: Pick<RunQuestion, "requestId">): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${id}\n${requestId}`)));
  const code = [...digest.slice(0, 3)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return answerCommand("approve", { commit, code, ...(branch && !queue && !id.startsWith("artifacts-landed-") ? { branch } : {}) });
};
