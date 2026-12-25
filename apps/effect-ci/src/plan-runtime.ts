// Runs only inside the plan sandbox (plan-isolate.ts): a Dynamic Worker with no bindings and no
// network. Never imported by the host Worker. It does what the plan Container's planScript does
// with the CLI (`effect-ci plan <goals>`), in one isolate, in milliseconds: the same JSON shape plannedChecks reads.
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import * as Effect from "effect/Effect";
import { MinimumLogLevel } from "effect/References";

// An exported step or workflow (the CLI's Target).
type Target = any;

/** What `effect-ci run <target>` can select (the CLI's runTargets). */
const runTargets = (module: Readonly<Record<string, unknown>>): Readonly<Record<string, Target>> =>
  Object.fromEntries(Object.entries(module).flatMap(([name, value]): Array<[string, Target]> =>
    CIInternal.isStep(value) || (name !== "default" && CIInternal.isWorkflow(value)) ? [[name, value as Target]] : []));

/** The CLI's selectedWorkflow: goals select exported targets; none selects the default workflow. */
const selected = (workflow: CI.Workflow<unknown>, targets: Readonly<Record<string, Target>>, goals: ReadonlyArray<string>): CI.Workflow<unknown> => {
  if (!goals.length) return workflow;
  const chosen = goals.map(goal => {
    const target = targets[goal];
    if (!target) throw new Error(`Unknown target: ${goal}`);
    return target;
  });
  const [first] = chosen;
  if (chosen.length === 1 && CIInternal.isWorkflow(first)) return first as CI.Workflow<unknown>;
  const goal = (target: Target) => CIInternal.isWorkflow(target) ? (target as CI.Workflow<unknown>).effect : target;
  return CI.workflow(`${workflow.id}/${goals.join("+")}`,
    chosen.length === 1 ? goal(first!) : Effect.forEach(chosen, goal, { concurrency: "unbounded", discard: true }));
};

/** The run's event, by name (deploy-credentials.ts runEventName), with an event run's payload. */
export interface EventSpec { readonly name: string; readonly ref?: string; readonly payload?: unknown }

/** The host plans as its Container did: the host workspace, the run's own event (CI.on plans its
 * handler for it; none is an unnamed push, as a plain run), the checkout directory. */
const planOf = async (workflow: CI.Workflow<unknown>, cwd: string, event: EventSpec | undefined, down?: ReadonlyArray<CIInternal.FailedCheck>): Promise<{ readonly plan: CI.WorkflowPlan; readonly error?: unknown }> => {
  // A workflow that fails still planned what it reached: the CLI reports that plan with its error.
  let failed: CI.WorkflowPlan | undefined;
  try {
    return { plan: (await Effect.runPromise(CI.run(workflow, {
      mode: "plan", output: "silent", ci: true, env: "test",
      onEvent: seen => { if (seen.type === "workflow.plan") failed = seen.plan; },
      event: event
        ? CIInternal.eventFromName(event.name, { provider: "cloudflare", ...(event.ref ? { ref: event.ref } : {}), ...(event.payload !== undefined ? { payload: event.payload } : {}) })
        : CIInternal.eventFromName("push", { unnamed: true, provider: "cloudflare" }),
      source: { checkout: Effect.succeed(CI.Workspace.local(cwd)) },
      // A plan is its result: nothing reads its log lines, and formatting them took longer than planning.
    }).pipe(Effect.provideService(MinimumLogLevel, "None"), Effect.provideService(CIInternal.ChecksAsked, down)))).plan };
  } catch (error) {
    if (!failed) throw error;
    return { plan: failed, error };
  }
};

/** `failed`: the checks that failed, for what comes next. `project`: what the CLI names its `CI.on` by, and so the approvals in its body. */
export const planProgram = async (module: Readonly<Record<string, unknown>>, goals: ReadonlyArray<string>, cwd: string, event?: EventSpec, failed: ReadonlyArray<CIInternal.FailedCheck> = [], project?: string) => {
  const workflow = module.default;
  if (!CIInternal.isWorkflow(workflow)) throw new Error(CIInternal.notAWorkflow("ci.ts", module));
  if (project !== undefined) for (const [name, value] of Object.entries(module))
    if (CIInternal.isWorkflow(value)) CIInternal.nameWorkflow(value as CI.Workflow<unknown>, name === "default" ? project : name);
  const targets = runTargets(module);
  CIInternal.nameSteps(module);
  const steps = new Map<string, CIInternal.AskedStep>(), whole = selected(workflow as CI.Workflow<unknown>, targets, goals);
  const { plan, error } = await planOf(CI.workflow(whole.id, whole.effect.pipe(Effect.provideService(CIInternal.StepsAsked, steps))), cwd, event, failed);
  // Another CI.image is an answer: the host runs again in it (host-images.ts). Any other failure isn't a plan.
  const message = error instanceof Error ? error.message : error === undefined ? undefined : String(error);
  if (message !== undefined && !message.includes("CI_IMAGE_REQUIRED:")) throw error;
  // Only some steps ask for another image: those that do, by id, each planned on its own. The host runs the others in this one.
  const asks = error instanceof AggregateError ? error.errors : [error];
  const imaged = message === undefined || !asks.every(ask => ask instanceof CIInternal.ImageRequiredError && ask.step !== undefined) ? undefined
    : (await Promise.all([...steps].map(async ([id, { step }]) =>
      await planOf(CI.workflow(id, step.pipe(Effect.provideService(CIInternal.StepServices, new Map([...steps].map(([other, { services }]) => [other, services] as const))))), cwd, event).then(planned => planned.error !== undefined, () => true) ? [id] : []))).flat();
  // Which events each exported workflow handles (EVENTS-1 routing): its CI.on keys, or every event.
  const on = Object.fromEntries(Object.entries(module).flatMap(([name, value]) => CIInternal.isWorkflow(value)
    ? [[name, CIInternal.routesOf(value as CI.Workflow<unknown>).length ? [...CIInternal.routesOf(value as CI.Workflow<unknown>)] : "all"] as const] : []));
  return { plan: { plan, ...(message === undefined ? {} : { error: { message } }) }, ...(imaged ? { imaged } : {}), on,
    // Which branches have a merge queue, and which are protected, by the workflow a push runs.
    queues: CIInternal.queuesOf(workflow as object), protects: CIInternal.protectedOf(workflow as object) };
};
