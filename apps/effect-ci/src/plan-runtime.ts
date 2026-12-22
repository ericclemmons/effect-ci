// Runs only inside the plan sandbox (plan-isolate.ts): a Dynamic Worker with no bindings and no
// network. Never imported by the host Worker. It does what the plan Container's planScript does
// with the CLI (`effect-ci plan <goals>`, `effect-ci list`, `effect-ci plan <target>` per target),
// in one isolate, in milliseconds: the same JSON shape plannedChecks reads.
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
const planOf = async (workflow: CI.Workflow<unknown>, cwd: string, event: EventSpec | undefined): Promise<{ readonly plan: CI.WorkflowPlan; readonly error?: unknown }> => {
  // A workflow that fails still planned what it reached: the CLI reports that plan with its error.
  let failed: CI.WorkflowPlan | undefined;
  try {
    return { plan: (await Effect.runPromise(Effect.provideService(CI.run(workflow, {
      mode: "plan", output: "silent", ci: true, env: "development",
      onEvent: seen => { if (seen.type === "workflow.plan") failed = seen.plan; },
      event: event
        ? CIInternal.eventFromName(event.name, { provider: "cloudflare", ...(event.ref ? { ref: event.ref } : {}), ...(event.payload !== undefined ? { payload: event.payload } : {}) })
        : CIInternal.eventFromName("push", { unnamed: true, provider: "cloudflare" }),
      source: { checkout: Effect.succeed(CI.Workspace.local(cwd)) },
      // A plan is its result: nothing reads its log lines, and formatting them took longer than planning.
    }), MinimumLogLevel, "None"))).plan };
  } catch (error) {
    if (!failed) throw error;
    return { plan: failed, error };
  }
};

export const planProgram = async (module: Readonly<Record<string, unknown>>, goals: ReadonlyArray<string>, cwd: string, event?: EventSpec) => {
  const workflow = module.default;
  if (!CIInternal.isWorkflow(workflow)) throw new Error("ci.ts must default-export a CI workflow");
  const targets = runTargets(module);
  const { plan, error } = await planOf(selected(workflow as CI.Workflow<unknown>, targets, goals), cwd, event);
  // Another CI.image is an answer: the host runs again in it (host-images.ts). Any other failure isn't a plan.
  const message = error instanceof Error ? error.message : error === undefined ? undefined : String(error);
  if (message !== undefined && !message.includes("CI_IMAGE_REQUIRED:")) throw error;
  // Only some steps ask for another image: the targets that do, each planned on its own. The host runs the others in this one.
  const asks = error instanceof AggregateError ? error.errors : [error];
  const imaged = message === undefined || !asks.every(ask => ask instanceof CIInternal.ImageRequiredError && ask.step !== undefined) ? undefined
    : (await Promise.all(Object.keys(targets).map(async name =>
      await planOf(selected(workflow as CI.Workflow<unknown>, targets, [name]), cwd, event).then(planned => planned.error !== undefined, () => true) ? [name] : []))).flat();
  // The action each exported target selects: the one node its own plan would end in (planScript).
  const nodes = new Map(plan.nodes.map(node => [node.id, node] as const));
  const rootOf = (ids: ReadonlyArray<string>) => {
    const consumed = new Set(ids.flatMap(id => nodes.get(id)?.dependencies ?? []));
    const roots = ids.filter(id => !consumed.has(id));
    return roots.length === 1 ? roots[0] : undefined;
  };
  const roots = await Promise.all(Object.entries(targets).filter(([name]) => /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(name)).map(async ([name, target]) => {
    const step = CIInternal.stepIdOf(target);
    // A step's plan is its part of this one, with the rollbacks that go with it. One this event's plan
    // doesn't reach runs nothing here, so what it selects doesn't matter.
    if (step !== undefined) {
      const own = new Set<string>();
      const visit = (id: string) => { if (nodes.has(id) && !own.has(id)) { own.add(id); nodes.get(id)!.dependencies.forEach(visit); } };
      visit(step);
      for (const node of plan.nodes) if (node.rollbackFor && own.has(node.rollbackFor)) visit(node.id);
      return [name, rootOf([...own])] as const;
    }
    const own = await planOf(target as CI.Workflow<unknown>, cwd, event);
    // One that throws partway only lists what it reached.
    if (own.error !== undefined) return [name, undefined] as const;
    const planned = own.plan.nodes;
    const consumed = new Set(planned.flatMap(node => node.dependencies));
    const ends = planned.filter(node => !consumed.has(node.id));
    return [name, ends.length === 1 ? ends[0]!.id : undefined] as const;
  }));
  // Which events each exported workflow handles (EVENTS-1 routing): its CI.on keys, or every event.
  const on = Object.fromEntries(Object.entries(module).flatMap(([name, value]) => CIInternal.isWorkflow(value)
    ? [[name, CIInternal.routesOf(value as CI.Workflow<unknown>).length ? [...CIInternal.routesOf(value as CI.Workflow<unknown>)] : "all"] as const] : []));
  return { plan: { plan, ...(message === undefined ? {} : { error: { message } }) }, ...(imaged ? { imaged } : {}), targets: Object.fromEntries(roots.filter(([, id]) => id)), on };
};
