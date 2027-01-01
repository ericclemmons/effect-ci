/** What each check of a host's run did and when, from the run's own events: for the end of a `ci push`, and `ci profile`.
 * Names and times only. The CLI loads it too, so it needs nothing of the host's. */
import { ImageBuilds, imageStageOf, newImage, type ImageStage } from "./image-build.ts";

/** One check, in ms on the host's clock. */
export interface HostStep {
  readonly id: string;
  /** `running`: its run was still going when this was read. `waiting`: for the answer to its approval. */
  readonly status: "ran" | "reused" | "failed" | "skipped" | "cancelled" | "running" | "waiting";
  /** Absent for one that never started. */
  readonly start?: number;
  readonly end?: number;
  /** When its own command began: before it, its Container started, checked out and installed. */
  readonly own?: number;
  /** How long it waited for a free Container. */
  readonly waitMs?: number;
  /** Why it ran, or was reused, where the host knows (packages/cloudflare/src/branch-supersede.ts `Because`). */
  readonly because?: { readonly reason: string; readonly files?: ReadonlyArray<string>; readonly is?: "new" | "gone"; readonly name?: string; readonly from?: string; readonly to?: string };
  /** Reused: the commit its pass ran on. */
  readonly commit?: string;
  /** Failed: the answer to its approval was no. */
  readonly rejected?: true;
  /** Failed: the command that looks inside it (ssh.ts). */
  readonly debug?: { readonly command: string };
  /** What its commands ran on: `Node.js 24.20.0 · Debian 13 x64 · 4 CPUs · 4 GB`, as its own Container said. */
  readonly machine?: string;
  /** The checks it waited for. */
  readonly needs?: ReadonlyArray<string>;
  /** What it needs that failed. */
  readonly waitsFor?: string;
  /** The host's words for why it was cancelled. */
  readonly why?: string;
  /** No check: the host built the project's own image (image-build.ts). */
  readonly image?: { readonly stages: ReadonlyArray<ImageStage> };
}

/** When the install in a check's launch ended, from the check's own result: its command began then. */
export const installEnd = (output: unknown): number | undefined => {
  const spans = (output as { readonly spans?: ReadonlyArray<{ readonly install?: true; readonly end?: unknown } | null> } | null | undefined)?.spans;
  const end = Array.isArray(spans) ? spans.find(span => span?.install)?.end : undefined;
  return typeof end === "number" ? end : undefined;
};

/** What a check's commands ran on, from what it did (`machineCall` in packages/ci/src/internal.ts). For people only. */
export const machineIn = (spans: unknown): string | undefined => {
  const said = Array.isArray(spans) ? (spans as ReadonlyArray<{ readonly name?: unknown } | null>).flatMap(span => typeof span?.name === "string" && span.name.startsWith("machine: ") ? [span.name.slice(9, 209)] : []) : [];
  return said[0];
};

/** The host's own steps: they run in the run's own Container, never a check's. */
export const hostSteps: ReadonlySet<string> = new Set(["checkout", "project workflow", "planned checks"]);

/** A check that an earlier pass answered, from the host's words for why (packages/cloudflare/src/branch-supersede.ts `ReusedFrom`). */
export const reusedStep = (id: string, { commit, why = "" }: { readonly commit?: string | undefined; readonly why?: string | undefined }): HostStep => {
  const reason = why === "only the commit id changed" ? "commit-id-only" : ["same commit", "inputs unchanged", "previously approved"].includes(why) ? why.replace(" ", "-") : undefined;
  return { id, status: "reused", ...(commit ? { commit } : {}), ...(reason ? { because: { reason } } : {}) };
};

/** Why a check ran, in a few words. */
export const whyRan = ({ reason, files = [], is, name, from, to }: NonNullable<HostStep["because"]>): string | undefined => {
  switch (reason) {
    case "inputs-changed": return `${files.join(", ")} ${is ? `is ${is}` : "changed"}`;
    case "setting-changed": return from ? `${name} ${from} → ${to}` : `${name} changed`;
    case "not-reusable": return `its earlier pass can't count: ${name}`;
    case "failed-before": return "it didn't pass before";
    case "superseded": return `its run on ${name} was superseded`;
    case "first-run": return "its first run";
    case "forced": return "asked to run everything";
    case "always": return `it always runs${name ? `: ${name}` : ""}`;
    case "asks-approval": return "it asks for approval each time";
    case "no-earlier-pass": return "no earlier pass it may reuse";
  }
};

/** A check no run started for: the commit its pass ran on, and why it counts. */
export interface AnsweredCheck { readonly check: string; readonly commit: string; readonly why: string; /** The run that pass ran in, when it ran there. */ readonly run?: string; readonly notes?: ReadonlyArray<string> }

export interface StepsEvent { readonly type?: string; readonly timestamp?: number; readonly stepName?: unknown; readonly output?: unknown }

type Seen = { -readonly [Key in keyof HostStep]?: HostStep[Key] } & { asked?: number; run?: string; approval?: boolean };

/** A Workflow step's check: `start:"test"-1`, `command:["test",3]:result-1`, after `<image>:` in a project's own image. */
const named = /^(?:[^:["]+:)?(check|slot|start|pause|waits|command|file):\[?"((?:[^"\\]|\\.)*)"(?:,(\d+))?/;

/** What a Workflow's step returned: an object, or its text. */
const outputOf = (output: unknown): unknown => { if (typeof output !== "string") return output; try { return JSON.parse(output); } catch { return undefined; } };

/** Reads the runs of one push, event by event. */
export class RunSteps {
  readonly #steps = new Map<string, Seen>();
  readonly #containers = new Set<string>();
  readonly #runs: string[] = [];
  readonly #ended = new Set<string>();
  /** Each question's step. */
  readonly #questions = new Map<string, string>();
  readonly #images = new Map<string, ImageBuilds>();

  follow(run: string): void { if (!this.#runs.includes(run)) this.#runs.push(run); }

  saw(run: string, { type, timestamp, stepName, output }: StepsEvent): void {
    this.follow(run);
    const images = this.#images.get(run) ?? new ImageBuilds();
    this.#images.set(run, images);
    images.saw({ ...(type ? { type } : {}), ...(timestamp === undefined ? {} : { timestamp }), stepName });
    if (imageStageOf(stepName)) return;
    // A question's wait, `approval:<question>-1`: answered, its step goes on, also before it says so itself.
    const [, question] = typeof stepName === "string" && /^approval:(?!request:)(.+?)(?: \(wait \d+\))?-\d+$/.exec(stepName) || [];
    const asks = question === undefined ? undefined : this.#steps.get(this.#questions.get(`${run} ${question}`) ?? "");
    if (asks && (type === "wait_started" || type === "wait_completed")) asks.approval = type === "wait_started";
    if (/^workflow_(completed|errored|terminated)$/.test(type ?? "")) this.#ended.add(run);
    // It runs no more code, so no step of it says how it ended.
    if (type === "workflow_terminated") for (const step of this.#steps.values()) if (step.run === run && !step.status && step.start !== undefined && !hostSteps.has(step.id!))
      Object.assign(step, { status: "cancelled", why: "its run was stopped", ...(timestamp === undefined ? {} : { end: timestamp }) });
    if (type === "step_completed" && typeof stepName === "string" && stepName.includes("approval:request:")) {
      const { stepId } = (outputOf(output) as { readonly approval?: { readonly stepId?: string } } | undefined)?.approval ?? {};
      if (!stepId || typeof timestamp !== "number") return;
      const key = `${run} ${stepId}`, step = this.#steps.get(key) ?? { id: stepId, run, start: timestamp };
      this.#steps.set(key, step);
      step.approval = true;
      this.#questions.set(`${run} ${stepName.replace(/^.*approval:request:|-\d+$/g, "")}`, key);
      return;
    }
    const [, kind, quoted] = typeof stepName === "string" && named.exec(stepName) || [];
    if (!kind || typeof timestamp !== "number") return;
    const id = JSON.parse(`"${quoted}"`) as string, key = `${run} ${id}`;
    if (id === "project workflow") return;
    const step = this.#steps.get(key) ?? { id, run };
    this.#steps.set(key, step);
    if (kind === "check") {
      const value = outputOf(output);
      const { result, why, because, after, commit, rejected, debug } = (value ?? {}) as { readonly result?: string; readonly debug?: HostStep["debug"]; readonly rejected?: string; readonly why?: string; readonly commit?: string; readonly after?: ReadonlyArray<string>; readonly because?: NonNullable<HostStep["because"]> };
      if (type !== "step_completed" || !result) return;
      step.end = timestamp;
      const installed = installEnd(value);
      if (installed !== undefined && step.own !== undefined) step.own = Math.min(timestamp, Math.max(step.own, installed));
      const [, needed] = result === "cancelled" && /^(.+) (?:failed|was cancelled)$/.exec(why ?? "") || [];
      step.status = result === "passed" ? "ran" : result === "reused" || result === "failed" ? result : needed ? "skipped" : "cancelled";
      const machine = machineIn((value as { readonly spans?: unknown } | undefined)?.spans);
      if (machine) step.machine = machine;
      if (because && (step.status === "ran" || step.status === "failed")) step.because = because;
      if (step.status === "reused") Object.assign(step, reusedStep(id, { commit, why }));
      if (rejected) step.rejected = true;
      if (debug) step.debug = debug;
      if (after?.length) step.needs = after;
      if (needed) step.waitsFor = needed; else if (result === "cancelled" && why) step.why = why.slice(0, 200);
      return;
    }
    step.start = Math.min(step.start ?? timestamp, timestamp);
    const name = stepName as string;
    // Answered: it goes on.
    if (kind === "slot" || kind === "start" || kind === "command") step.approval = false;
    if (kind === "start" && type === "step_started") this.#containers.add(`${run} ${name}`);
    // No slot was free: it starts once it has one, in a step of its own.
    if (kind === "start" && type === "step_completed" && outputOf(output) === false) this.#containers.delete(`${run} ${name}`);
    // The last command is the check's own (standalone-program.ts).
    if (kind === "command" && type === "wait_started") step.own = timestamp;
    if (kind === "waits" || kind === "slot" && name.includes(":granted")) {
      if (type === "wait_started") step.asked = timestamp;
      else if (type === "wait_completed" && step.asked !== undefined) step.waitMs = (step.waitMs ?? 0) + timestamp - step.asked;
    }
  }

  /** The checks of a run that wait for a person, once nothing else in it is going on. */
  waiting(run: string): ReadonlyArray<string> {
    const going = this.#ended.has(run) ? [] : [...this.#steps.values()].filter(step => step.run === run && !step.status && step.start !== undefined && !hostSteps.has(step.id!));
    return going.every(({ approval }) => approval) ? going.map(({ id }) => id!) : [];
  }

  /** Checks that an earlier run answered, with no run of their own. */
  reused(steps: ReadonlyArray<AnsweredCheck>): void { for (const { check, ...from } of steps) this.#steps.set(` ${check}`, reusedStep(check, from)); }

  /** In the order they started. A check that ran in one of the runs isn't one that another run reused. */
  take(): { readonly runs: ReadonlyArray<string>; readonly containers: number; readonly steps: ReadonlyArray<HostStep> } {
    const steps = new Map<string, HostStep>();
    for (const { asked: _, run, approval, ...step } of this.#steps.values()) {
      if (!step.status && step.start !== undefined && !this.#ended.has(run!) && !hostSteps.has(step.id!)) step.status = approval ? "waiting" : "running";
      if (!step.id || !step.status) continue;
      const { start, end, own, waitMs, ...what } = step as HostStep, known = steps.get(step.id);
      if (known && known.status !== "reused" && what.status !== "ran" && what.status !== "failed") continue;
      steps.set(step.id, what.status === "reused" || what.status === "skipped" || start === undefined ? what : { ...what, start, ...(end === undefined ? {} : { end }), ...(own === undefined ? {} : { own }), ...(waitMs ? { waitMs } : {}) });
    }
    for (const images of this.#images.values()) {
      const build = images.take();
      if (build) steps.set(` ${newImage}`, { id: newImage, status: build.status, start: build.start, ...(build.end === undefined ? {} : { end: build.end }), image: { stages: build.stages } });
    }
    return { runs: this.#runs, containers: this.#containers.size, steps: [...steps.values()].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) || 0) };
  }
}
