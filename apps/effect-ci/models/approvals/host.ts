// A host with one project, for ../../domain/approvals. Real: its run and its questions, what it remembers of a branch, the plan, and the
// CLI in each Container, with a folder as its machine. Simulated: Cloudflare, Git's storage, and the tracer: a command read what it says it read.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Aggregate } from "@alchemy.run/domain";
import type * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import { main } from "../../../../packages/cli/src/index.ts";
import { BranchState, runSuperseded } from "../../../../packages/cloudflare/src/branch-supersede.ts";
import { planProgram } from "../../src/plan-runtime.ts";
import { run, type Platform } from "../../src/standalone-run.test-support.ts";
import { Asked, type Push as Main, TakenDown, WentOnline } from "../../domain/approvals/approvals.ts";

export type Files = Readonly<Record<string, string>>;
/** Its ci.ts, made anew for each process. What it ships goes into `log`. */
export type Project = (log: string) => Record<string, unknown>;
export const folderWith = (files: Files) => { const folder = mkdtempSync(join(tmpdir(), "effect-ci-approvals-")); write(join(folder, "app"), files); return folder; };
export const write = (folder: string, files: Files) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); } };

/** What a machine's CLI prints is its result, and the host's own log nobody's. */
const printed = new AsyncLocalStorage<{ stdout: string; stderr: string }>();
for (const name of ["stdout", "stderr"] as const) {
  const write = process[name].write.bind(process[name]) as (...args: ReadonlyArray<unknown>) => boolean;
  process[name].write = ((...args: ReadonlyArray<unknown>) => { const into = printed.getStore(); if (!into) return write(...args); into[name] += String(args[0]); return true; }) as never;
}
let turn: Promise<unknown> = Promise.resolve();
/** One process at a time, in `folder`, which knows nothing of an earlier one. */
const alone = <A>(folder: string, environment: Files, work: () => Promise<A>): Promise<A> => {
  const result = turn.then(async () => {
    const before = process.env, cwd = process.cwd();
    process.chdir(folder);
    CIInternal.loadedSteps.clear(); CIInternal.readVariables.clear();
    // No Git there: a run asks it for a repository some twenty times, and there is none.
    process.env = { PATH: "/bin", ...environment };
    try { return await work(); } finally { process.env = before; process.chdir(cwd); }
  });
  turn = result.catch(() => {});
  return result;
};

const sha = (text: string) => createHash("sha1").update(text).digest("hex");
const receiptKey = JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }));
/** No two commits have one name, also on two hosts: this process remembers what differs between them. */
let commits = 0, runs = 0;

export type Event = Aggregate.EventOf<typeof Main>;
export interface Push {
  /** What is said each time it waits, for that many milliseconds at most: `undefined` when nobody says anything in time. */
  readonly answer: (atMost: number) => string | undefined;
  /** Whether the machine that asked is gone, once somebody looks. */
  readonly lost?: () => boolean;
  /** What an outsider sees, as it happens. */
  readonly tell?: (what: Event) => void;
  readonly branch?: string; readonly lands?: boolean; readonly scheduled?: boolean; readonly force?: boolean;
  /** Another run of the last commit. */
  readonly same?: boolean; readonly queued?: boolean;
  readonly secret?: string; readonly account?: string; readonly version?: string;
}
export const host = () => {
  const trees = new Map<string, Files>(), landed: string[] = [], branches = new Map<string, BranchState>();
  const artifacts = { get: async () => ({ [Symbol.dispose]() {}, info: async () => ({ defaultBranch: "main" }), log: async () => [], createToken: async () => ({ plaintext: "read" }),
    // Each commit is one folder of files.
    readCommit: async (id: string) => trees.has(id) ? { treeHash: id } : null, readBlob: async () => null,
    readTree: async (id: string) => Object.entries(trees.get(id) ?? {}).map(([name, text]) => ({ name, type: "blob", mode: "100644", hash: sha(text) })) }) };
  const storage = () => { const values = new Map<string, unknown>(); return { get: async (key: string) => values.get(key), delete: async (keys: ReadonlyArray<string>) => { for (const key of keys) values.delete(key); },
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([key]) => key.startsWith(prefix))) } as never; };
  const branchOf = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  const commit = (files: Files, lands = true) => { const id = sha(`${++commits}`); trees.set(id, files); if (lands) landed.unshift(id); return id; };
  /** Every question somebody saw, what went online and is still there, and why the run failed. */
  const push = async (project: Project, files: Files, { answer, lost, tell, branch = "main", lands, scheduled, force, same, queued, secret = "one", account = "0", version = "1.2.3" }: Push) => {
    const revision = same ? landed[0]! : commit(files, lands ?? !queued), asked: string[] = [], online: string[] = [], machines = new Map<string, string>(), answers = new Map<string, string>();
    const event: { readonly name: string; readonly ref?: string } = scheduled ? { name: "schedule" } : queued ? { name: "merge_group", ref: `refs/effect-ci/queue/main/${revision}` } : { name: "push", ref: `refs/heads/${branch}` };
    const machine = (id: string) => machines.get(id) ?? machines.set(id, folderWith({ ...files, ".agents/ci.ts": "" })).get(id)!;
    const shipped = (id: string) => { const log = join(machine(id), "log"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => line.split(":") as [what: string, files: string]) : []; };
    let question = "";
    /** Container `id` runs the host's command: the variables it sets, and `ci run …`. */
    const execute = async (id: string, command: string) => {
      const line = command.split("\n").at(-1)!, args = /\$r (run .*)$/.exec(line)?.[1]!.match(/(?:[^\s']|'[^']*')+/g)!.map(arg => arg.replaceAll("'", ""));
      if (!args) return { exitCode: 0, stdout: "", stderr: "" };
      const variables = Object.fromEntries([...line.matchAll(/(?<= )(EFFECT_CI_\w+)=([\w,.-]+)(?= )/g)].map(([, name, value]) => [name!, value!]));
      const folder = machine(id), before = shipped(id).length, said = { stdout: "", stderr: "" };
      const exitCode = await printed.run(said, () => alone(join(folder, "app"), { ...variables, HOME: folder, NO_COLOR: "1", EFFECT_CI_EVENT: event.name, ...(event.ref ? { GITHUB_REF: event.ref } : {}), TOKEN: secret, CLOUDFLARE_API_TOKEN: "minted", EFFECT_CI_ENV: "TOKEN,CLOUDFLARE_API_TOKEN" }, async () => {
        const { default: workflow, ...steps } = project(join(folder, "log"));
        return await main({ workflow: workflow as CI.Workflow<unknown>, steps }, args, join(folder, "app/.agents/ci.ts")) as number;
      }));
      for (const [what] of shipped(id).slice(before)) if (what.startsWith("undo ")) { online.splice(online.lastIndexOf(what.slice(5)), 1); tell?.(new TakenDown({ what: what.slice(5) as TakenDown["what"] })); } else { online.push(what); tell?.(new WentOnline({ what: what as WentOnline["what"] })); }
      question = /::effect-ci-approval-request::(.*)/.exec(said.stderr)?.[1] ?? question;
      return { exitCode, ...said };
    };
    const platform: Platform = {
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts, EFFECT_CI_RECEIPT_KEY: receiptKey, EFFECT_CI_CLI_VERSION: version, EFFECT_CI_DEPLOY_ACCOUNT_ID: account.repeat(32), CLOUDFLARE_DEPLOY_TOKEN: "minted",
        EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: secret, hosts: ["api.example.com"] }) },
      store: { landed: async (_repo: string, on: string, id: string) => on === "main" && landed.includes(id), landings: async () => landed, forRepository: async () => [] },
      object: (kind, id) => kind === "Branch" ? branchOf(id) : undefined,
      onApproval: (wait, atMost) => {
        // Cloudflare gives a wait it has an answer for that same answer again.
        if (answers.has(wait)) return answers.get(wait)!;
        if (!wait.includes("(wait ")) { asked.push((JSON.parse(question) as { title: string }).title); tell?.(new Asked({ question: asked.at(-1)! })); }
        const said = answer(atMost);
        if (said === undefined) throw new Error("Timed out waiting for the event");
        answers.set(wait, said);
        return said;
      },
      lost: () => { const gone = lost?.() ?? false; if (gone) machines.clear(); return gone; },
      onLaunch: async ({ stepId, command, root, cwd, supersede }, options, id) => {
        if (!supersede) return execute(id, command);
        const { run, commit, variables } = supersede, untraced = command.includes(CIInternal.untracedCheckMarker);
        let exitCode = 0;
        return runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run, commit, variables, interrupt: async () => {},
          execute: async () => { const result = await execute(id, command); exitCode = result.exitCode; return result; },
          readFile: async path => path.includes("variables-") ? "[]" : path.endsWith(".reads") || untraced ? undefined : path.endsWith(".before") ? "null\n//\n"
            : JSON.stringify({ exitCode, incomplete: null, followed: true, readDirs: [], writes: [], reads: shipped(id).flatMap(([, files]) => files.split(" ").filter(Boolean)).map(file => `${root}/${file}`) }) });
      },
    };
    const { failure } = await printed.run({ stdout: "", stderr: "" }, async () => {
      const plan = JSON.stringify(await alone(tmpdir(), {}, () => planProgram(project("log"), [], "/workspace/repository", event)));
      return run({ repository: `https://${"0".repeat(32)}.artifacts.cloudflare.net/git/acme/app.git`, revision, ...(scheduled ? { schedule: { cron: "0 0 * * *", scheduledTime: 1 } } : {}), ref: event.ref ?? "refs/heads/main", ...(queued ? { queue: { base: "main" } } : {}), ...(force ? { force } : {}) },
        { ...platform, plan: () => plan }, `run-${++runs}`);
    });
    for (const folder of machines.values()) rmSync(folder, { recursive: true, force: true });
    return { asked, online, failure };
  };
  return { commit, push };
};
