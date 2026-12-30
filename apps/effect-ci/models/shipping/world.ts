// Everything outside a deploy: one repository, the platform that runs are on, and what is live. The host's real runs (EffectCIWorkflow)
// play in it, with its real records of them and of what landed.
import { createHash } from "node:crypto";
import * as CIInternal from "@effect-ci/ci/internal";
import { BranchState, runSuperseded, supersededExitCode, type BranchEvent } from "../../../../packages/cloudflare/src/branch-supersede.ts";
import { commitChecks } from "../../src/commit-checks.ts";
import type { EndDeploy } from "../../domain/shipping/shipping.ts";
import { landedRunId, queueRef, startLandedRun, type RunIndex } from "../../src/artifacts-push.ts";
import { plannedSteps } from "../../src/plan.test-support.ts";
import { answering, Host, run, type Platform } from "../../src/standalone-run.test-support.ts";

export type End = typeof EndDeploy.fields.how.Type;
/** What somebody outside sees of a step: what it does, or what it leaves live. `deploys`: whatever it is called. */
export type Fact = { readonly by: string; readonly step: string; readonly deploys: boolean } & (
  | { readonly did: "starts" | "is stopped" } | { readonly did: "ships"; readonly version: string; readonly half: boolean });
const sha = (text: string) => createHash("sha1").update(text).digest("hex"), namespace = "acme";
let worlds = 0;

export const world = (main = "main") => {
  // The host remembers a repository's main branch, and what changed between two commits: each world has its own of both.
  const repo = `app-${++worlds}`, repository = `https://${"0".repeat(32)}.artifacts.cloudflare.net/git/${namespace}/${repo}.git`;
  const idOf = (by: string) => sha(`${repo} ${by}`);
  /** Every read and write of the host's records: while there are none, nothing moves. */
  let moves = 0;
  const storage = () => {
    const values = new Map<string, unknown>();
    return {
      get: async (key: string) => { moves++; return structuredClone(values.get(key)); },
      put: async (key: string | object, value?: unknown) => {
        moves++;
        for (const [name, entry] of Object.entries(typeof key === "string" ? { [key]: value } : key)) values.set(name, structuredClone(entry));
      },
      delete: async (keys: string | ReadonlyArray<string>) => { moves++; return [keys].flat().map(name => values.delete(name)).some(Boolean); },
      list: async ({ prefix }: { readonly prefix: string }) => { moves++; return new Map([...values].filter(([name]) => name.startsWith(prefix))); },
    } as unknown as ConstructorParameters<typeof BranchState>[0];
  };
  /** What anybody outside may change at any time. */
  const outside = { head: "", version: "1.2.3", account: "0".repeat(32), secret: "one", secretChangedTo: undefined as string | undefined,
    /** The name of the step that deploys. */
    deploy: "deploy",
    /** What the platform says of a run, when that isn't what it knows. */
    says: new Map<string, string>(),
    /** The steps that are at work until somebody ends them: `Ada deploy`. */
    held: new Set<string>(),
    /** The steps that fail. */
    fails: new Set<string>(),
    /** The steps that can't be stopped for certain. */
    unstoppable: new Set<string>() };
  // A commit goes by its author's name.
  const commits = new Map<string, { readonly by: string; readonly files: { readonly app: string; readonly readme: string } }>();
  const trees = new Map<string, ReadonlyArray<object>>();
  const artifacts = { get: async () => ({ info: async () => ({ defaultBranch: main, remote: repository }), log: async () => [{ hash: outside.head }],
    readCommit: async (id: string) => {
      const entries = Object.entries(commits.get(id)!.files).map(([name, text]) => ({ name, type: "blob", mode: "100644", hash: sha(text) }));
      const treeHash = sha(JSON.stringify(entries));
      trees.set(treeHash, entries);
      return { treeHash, parents: [] };
    },
    readTree: async (hash: string) => trees.get(hash) ?? null, readBlob: async () => null,
    createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) } as unknown as Artifacts;
  const status = new Map<string, string>();
  const workflow = {
    create: async ({ id }: { readonly id: string }) => { if (status.has(id)) throw Error("instance.already_exists"); status.set(id, "queued"); },
    get: async (id: string) => {
      const said = outside.says.get(id) ?? status.get(id) ?? "throws instance.not_found";
      if (said.startsWith("throws ")) throw Error(said.slice(7));
      return { status: async () => ({ status: said }) };
    },
  };
  const happened: Fact[] = [];
  /** Each step that started, by its Container. */
  const started = new Map<string, { readonly step: string; readonly end: (how: End) => void; readonly stop: () => void }>();
  const branches = new Map<string, BranchState>();
  const branch = (id: string) => branches.get(id) ?? branches.set(id, (() => {
    const listeners = new Set<(event: BranchEvent) => void>();
    return new class extends BranchState {
      readonly listeners = listeners;
      override async update(attempt: string, patch: Parameters<BranchState["update"]>[1]) {
        await super.update(attempt, patch);
        const now = patch.state && patch.state !== "running" ? await this.attempt(attempt) : undefined;
        if (now) for (const tell of [...listeners]) tell({ attempt: now });
      }
      async watch() {} async unwatch() {} async nudge() {}
    }(storage(), async container => {
      const step = started.get(container);
      if (step && outside.unstoppable.has(step.step)) throw Error("Its Container still runs");
      step?.stop();
    });
  })()).get(id)!;
  const host = new Host({ storage: storage() }, {});
  const index = Object.fromEntries(["landed", "setLanded", "landedFirst", "landings", "runFor", "setRunFor", "keptPlan", "keepPlan", "startPlan", "endPlan", "plansGoing",
    "answeredBy", "setAnswered"].map(name => [name, host[name].bind(host)])) as unknown as Required<RunIndex>;
  const secret = (value: string) => ({ EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value, hosts: ["api.example.com"] }) });
  const environment = () => ({ EFFECT_CI_ARTIFACTS_NAMESPACE: namespace, ARTIFACTS: artifacts, EFFECT_CI_CLI_VERSION: outside.version,
    EFFECT_CI_DEPLOY_ACCOUNT_ID: outside.account, CLOUDFLARE_DEPLOY_TOKEN: "deploy-token", ...secret(outside.secret) });
  const planned = (id: string, after: string[], secrets?: string[]) => ({ id, target: id, dependencies: [], after, ...(secrets ? { secrets } : {}) });
  const plan = () => JSON.stringify({ plan: plannedSteps([planned("check", []), planned(outside.deploy, ["check"], ["TOKEN", "CLOUDFLARE_API_TOKEN"]),
    planned("announce", [outside.deploy])]) });
  const allowed = new Set<string>();
  const platform = (): Platform => ({
    plan, environment: environment(), object: (name, id) => name === "Branch" ? branch(id) : undefined,
    store: { ...index, get: workflow.get, forRepository: async () => [] },
    objectEnvironment: outside.secretChangedTo ? secret(outside.secretChangedTo) : {},
    onContainer: (name, _method, [, ...given]) => { if (JSON.stringify(given).includes('"CLOUDFLARE_API_TOKEN":')) allowed.add(name); },
    onLaunch: async ({ stepId, command, root, cwd, supersede }, options, name) => {
      const { by, files } = commits.get(supersede?.commit ?? outside.head)!, isDeploy = stepId === outside.deploy;
      const step = `${by} ${stepId}`, it = { by, step: stepId, deploys: isDeploy }, container = `${supersede?.run} ${stepId}`;
      let exitCode: number | undefined;
      const ships = (half: boolean) => { if (isDeploy) happened.push({ ...it, did: "ships", version: files.app, half }); };
      const stop = () => {
        if (exitCode !== undefined) return;
        happened.push({ ...it, did: "is stopped" });
        ships(true);
        exitCode = 137;
      };
      const execute = () => new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
        const over = (code: number) => { exitCode = code; resolve({ exitCode: code, stdout: "", stderr: "" }); };
        if (isDeploy && !allowed.has(name)) return over(CIInternal.checkExit.own);
        happened.push({ ...it, did: "starts" });
        const end = (how: End) => {
          if (exitCode !== undefined) return;
          if (how === "its answer gets lost") return reject(Error("Network connection lost."));
          ships(how !== "passes");
          // It fails with the very code the host gives one that a newer commit replaced.
          over(how === "passes" ? 0 : supersededExitCode);
        };
        started.set(container, { step, end, stop });
        if (outside.fails.has(step)) over(CIInternal.checkExit.own); else if (!outside.held.has(step)) end("passes");
      });
      // The host keeps no records of a run without a branch, or of another host's repository.
      if (!supersede || !options) return execute();
      const { listeners } = options.coordinator as unknown as { readonly listeners: Set<(event: BranchEvent) => void> }, { run, commit, variables } = supersede;
      const subscribe = async (listener: (event: BranchEvent) => void) => { listeners.add(listener); return async () => { listeners.delete(listener); }; };
      return runSuperseded({ ...options, subscribe }, {
        stepId, command, root, cwd, container, run, commit, variables, execute, interrupt: async () => stop(),
        readFile: async path => path.includes("variables-") ? "[]" : path.endsWith(".reads") ? undefined : path.endsWith(".before") ? "null\n//\n"
          : JSON.stringify({ exitCode, incomplete: null, followed: true, reads: [`${root}/app`], readDirs: [], writes: [] }) })
        .catch(() => ({ error: "Its answer got lost" }));
    },
  });
  const start = async (id: string, parameters: object) => {
    status.set(id, "running");
    const { failure, output } = await run({ trigger: "remote", repository, ...parameters }, platform(), id);
    if (status.get(id) === "running") status.set(id, failure ? "errored" : "complete");
    return commitChecks(id, { status: status.get(id)!, output });
  };
  const runOf = (by: string) => landedRunId(repo, main, idOf(by)), ref = `refs/heads/${main}`;
  return { repo, repository, ref, idOf, runOf, outside, workflow, index, environment, start, happened,
    /** What main's records say of why a step waits. */
    log: async () => (await Promise.all([...branches.values()].map(each => each.timeline()))).flat(),
    commit: (by: string, app: string, readme = "") => { commits.set(idOf(by), { by, files: { app, readme } }); return idOf(by); },
    /** The queue checks it first, once. */
    lands: async (by: string) => { const revision = idOf(by); await start(`queue-${revision}`, { ref: queueRef(main, revision), revision, queue: { base: main } }); outside.head = revision; await index.setLanded(repo, main, revision); },
    /** No queue: nothing checked it before. */
    landsFirst: async (by: string) => { outside.head = idOf(by); await index.setLanded(repo, main, idOf(by), true); },
    /** Main's own run of a commit that landed, unless the host says that nothing has to run. */
    mainRuns: async (by: string) => {
      const made = await startLandedRun(environment(), workflow as never, index, repo, main, idOf(by), answering(platform()));
      return made && !("answered" in made) ? start(runOf(by), { ref, revision: idOf(by) }) : undefined;
    },
    end: (step: string, how: End = "passes") => { for (const each of started.values()) if (each.step === step) each.end(how); },
    /** Waits until nothing moves any more: whatever still goes on then waits for something outside. The hashes are there because the host's own run on other
     * threads: ours only come back after those that were asked for before. */
    still: async () => {
      for (let quiet = 0, before = -1; quiet < 20; before = moves) {
        await Promise.all([new Promise(resolve => setImmediate(resolve)), ...Array.from({ length: 8 }, () => crypto.subtle.digest("SHA-256", new Uint8Array(64)))]);
        quiet = before === moves ? quiet + 1 : 0;
      }
    } };
};
