/** The build of a project's own image (CI.image) in a run that the host had no such image for (host-images.ts), read from the
 * run's events. Only for people. The run page and the CLI load it too, so it needs nothing of the host's. */

/** Its name wherever a run's steps are listed. */
export const newImage = "Build the new image";

/** What the host knows of it, in order. */
const stages = {
  checkout: { name: "start a machine, check out", now: "starting a machine for it", still: "starting a machine for the new image", done: "machine started" },
  build: { name: "build", now: "building", still: "building the new image", done: "built" },
  push: { name: "push", now: "pushing", still: "pushing the new image", done: "pushed" },
  ready: { name: "wait until Cloudflare can start it", now: "waiting until Cloudflare can start it", still: "waiting until Cloudflare can start the new image", done: "ready" },
} as const;
type Stage = keyof typeof stages;
const order = Object.keys(stages) as ReadonlyArray<Stage>;

/** The stage a Workflow step belongs to: `build image-<hash>:…` steps make the image and push it, `image-<hash>: prepare` waits for it. */
export const imageStageOf = (stepName: unknown): Stage | undefined => {
  if (typeof stepName !== "string") return undefined;
  if (/^image-[0-9a-f]{12}: prepare-\d+$/.test(stepName)) return "ready";
  const [, rest] = /^build image-[0-9a-f]{12}:(.*)$/.exec(stepName) ?? [];
  if (rest === undefined) return undefined;
  return /^(?:\w+:\[?")?push image-/.test(rest) ? "push" : /^(?:command:\["|check:")?build image-/.test(rest) ? "build" : "checkout";
};

export interface ImageStage { readonly stage: Stage; readonly name: string; readonly start: number; /** Absent while it goes on. */ readonly end?: number }
export interface ImageBuild {
  readonly status: "running" | "ran" | "failed" | "cancelled";
  readonly start: number;
  readonly end?: number;
  readonly stages: ReadonlyArray<ImageStage>;
}

/** Follows one run. A step that starts again after the run slept is still the same one. */
export class ImageBuilds {
  readonly #seen = new Map<Stage, { readonly start: number; end: number }>();
  #ready = false;
  #ended: "failed" | "cancelled" | undefined;

  saw({ type, timestamp, stepName }: { readonly type?: string; readonly timestamp?: number; readonly stepName?: unknown }): void {
    if (type === "workflow_errored" || type === "workflow_terminated") this.#ended ??= type === "workflow_errored" ? "failed" : "cancelled";
    const stage = imageStageOf(stepName);
    if (!stage || typeof timestamp !== "number") return;
    const known = this.#seen.get(stage);
    if (known) known.end = Math.max(known.end, timestamp); else this.#seen.set(stage, { start: timestamp, end: timestamp });
    if (stage === "ready" && type === "step_completed") this.#ready = true;
  }

  /** Undefined when the run built none. */
  take(): ImageBuild | undefined {
    const seen = order.flatMap(stage => { const at = this.#seen.get(stage); return at ? [{ stage, ...at }] : []; }), last = seen.at(-1);
    if (!last) return undefined;
    const status = this.#ready ? "ran" : this.#ended ?? "running", over = status !== "running";
    // Each goes on until the next begins: nothing else happens between them.
    return { status, start: seen[0]!.start, ...(over ? { end: last.end } : {}),
      stages: seen.map(({ stage, start, end }, index) => ({ stage, name: stages[stage].name, start, ...(seen[index + 1] ? { end: seen[index + 1]!.start } : over ? { end } : {}) })) };
  }
}

const took = (ms: number) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`; };

/** What a push says of it: each stage that is still going on after `ms`, and that the image is ready. */
export const imageProgress = (progress: (line: string) => void, ms = 2000) => {
  const builds = new ImageBuilds(), said = new Set<Stage>();
  let timer: ReturnType<typeof setTimeout> | undefined, stopped = false, heard: Stage | undefined;
  const now = () => { const build = stopped ? undefined : builds.take(); return build?.status === "running" ? build.stages.at(-1) : undefined; };
  const say = () => {
    const stage = now();
    if (!stage || said.has(stage.stage)) return;
    said.add(stage.stage);
    const before = builds.take()!.stages.at(-2);
    progress(`${newImage}: ${stages[stage.stage].now}${before ? ` (${stages[before.stage].done} in ${took(before.end! - before.start)})` : ""}`);
  };
  const stop = () => { stopped = true; clearTimeout(timer); };
  return {
    saw(event: Parameters<ImageBuilds["saw"]>[0]) {
      if (stopped) return;
      builds.saw(event);
      const build = builds.take(), stage = now()?.stage;
      if (stage !== heard) { clearTimeout(timer); heard = stage; if (stage) timer = setTimeout(say, ms); }
      if (!build || build.status === "running") return;
      if (build.status === "ran" && said.size) progress(`✓ ${newImage}: ready in ${took(build.end! - build.start)}`);
      stop();
    },
    /** What goes on now, for a push that has nothing new to say. */
    still: () => { const stage = now(); return stage && said.has(stage.stage) ? `still ${stages[stage.stage].still} (${took(Date.now() - stage.start)})` : undefined; },
    stop,
    [Symbol.dispose]: stop,
  };
};
