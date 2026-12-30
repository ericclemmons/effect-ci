// Plays the table of ../../domain/approvals on a host, and as `ci run` on a laptop.
// What a row can say is listed here word for word: a new one doesn't compile until somebody says how it is played.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Again } from "../../domain/approvals/scenes.ts";
import { folderWith, host, write, type Files, type Push } from "./host.ts";
import { deploying, type Ships } from "./projects.ts";

type Only = NonNullable<Again["only"]>;
type Place = NonNullable<Only["on"]>;
/** `only`: elsewhere nobody can play it. */
interface Differs { readonly only?: Place; readonly files?: Files; readonly title?: string; readonly code?: string; readonly ignored?: string; readonly account?: string; readonly push?: Partial<Push> }
const changes: Readonly<Record<Again["changed"][number], Differs>> = {
  "app.txt": { files: { "app.txt": "2" } },
  "smoke.txt": { files: { "smoke.txt": "2" } },
  "README.md": { files: { "README.md": "2" } },
  "a file the deploy's code reads": { files: { "limits.txt": "2" } },
  "what is built before the question": { files: { "build.txt": "2" } },
  "the question": { title: "Ship 2.0?" },
  "the account it deploys to": { account: "f" },
  "what ci.ts says": { only: "a laptop", code: "// Changed." },
  "a file Git ignores": { only: "a laptop", ignored: "2" },
  "the deploy's secret": { only: "a host", push: { secret: "two" } },
  "effect-ci's version": { only: "a host", push: { version: "1.2.4" } },
};
interface Yes { readonly only?: Place; readonly says?: "rejected"; readonly branch?: string; readonly fails?: true; readonly push?: Partial<Push> }
const yeses: Readonly<Record<NonNullable<Again["theYes"]>, Yes>> = {
  "was a no": { says: "rejected" },
  "came on another branch": { branch: "feature", push: { branch: "feature", lands: false } },
  "came for a commit that never landed": { only: "a host", push: { lands: false } },
  "came in a scheduled run": { only: "a host", push: { scheduled: true } },
  "let a deploy go that failed": { fails: true },
};
const between: Readonly<Record<NonNullable<Again["between"]>, { readonly only?: Place; readonly says?: "approved" | "rejected" }>> = {
  "a yes": { says: "approved" },
  "a no": { only: "a host", says: "rejected" },
  "no answer": { only: "a host" },
};
const lastRuns: Readonly<Record<NonNullable<Again["run"]>, { readonly only?: Place; readonly same?: true; readonly flags?: ReadonlyArray<string>; readonly push?: Partial<Push> }>> = {
  "is forced": { flags: ["--force"], push: { force: true } },
  "is another one of the same commit": { same: true, push: { same: true } },
  "is the merge queue's": { only: "a host", push: { queued: true } },
};
const deploys: Readonly<Record<NonNullable<Again["deploy"]>, Partial<Ships>>> = { "can't be traced": { untraced: true }, "always runs": { always: true } };

/** The project's files at the yes, and now, and the rest of what a row says. */
const read = (row: Again, asks: Ships["asks"], on: Place) => {
  const now = row.changed.map(what => changes[what]), yes = row.theYes ? yeses[row.theYes] : {}, meanwhile = row.between && between[row.between], last = row.run ? lastRuns[row.run] : {};
  for (const { only = on } of [...now, yes, meanwhile ?? {}, last] as ReadonlyArray<{ readonly only?: Place }>) if (only !== on) throw Error(`This row can only be played on ${only}: say so in its \`only\``);
  const files = { "build.txt": "1", "app.txt": "1", "smoke.txt": "1", "README.md": "1", "limits.txt": "1", ".gitignore": "ignored.txt\n.effect-ci\n" };
  const project: Ships = { title: "Ship it?", asks, untraced: false, always: false, fails: yes.fails === true, ...(row.deploy ? deploys[row.deploy] : {}) };
  const change: Differs = Object.assign({}, ...now);
  return { yes, meanwhile, last, change, first: files, other: { ...files, "app.txt": "other" }, now: Object.assign({}, files, ...now.map(({ files }) => files)) as Files, project, projectNow: { ...project, title: change.title ?? project.title } };
};
/** Whether somebody was asked, each time it ran. */
type Asked = ReadonlyArray<boolean>;

const onAHost = async (row: Again, asks: Ships["asks"]): Promise<Asked> => {
  const { push } = host(), { yes, meanwhile, last, change, first, other, now, project, projectNow } = read(row, asks, "a host"), runs: Array<Awaited<ReturnType<typeof push>>> = [];
  runs.push(await push(deploying(project), first, { answer: () => yes.says ?? "approved", ...yes.push }));
  if (meanwhile) runs.push(await push(deploying(project), other, { answer: () => meanwhile.says }));
  runs.push(await push(deploying(projectNow), now, { answer: () => "approved", ...(change.account ? { account: change.account } : {}), ...change.push, ...last.push }));
  return runs.map(({ asked }) => asked.length > 0);
};

const execute = promisify(execFile), cli = fileURLToPath(new URL("../../../../packages/cli/src/effect-ci.ts", import.meta.url)), { PATH } = process.env;
/** Some sixty laptops start the same CLI: only the first one compiles it. */
const NODE_COMPILE_CACHE = mkdtempSync(join(tmpdir(), "effect-ci-approvals-compiled-"));
process.on("exit", () => rmSync(NODE_COMPILE_CACHE, { recursive: true, force: true }));
const onALaptop = async (row: Again, asks: Ships["asks"]): Promise<Asked> => {
  const { yes, meanwhile, last, change, first, other, now, project, projectNow } = read(row, asks, "a laptop"), folder = folderWith({ "ignored.txt": "1" }), cwd = join(folder, "app");
  const git = (...args: ReadonlyArray<string>) => execute("git", ["-c", "user.name=ada", "-c", "user.email=ada@example.invalid", ...args], { cwd, env: { PATH } });
  const save = async (now: Files, { title, ...more }: Ships, code = "") => {
    write(cwd, { ...now, "question.txt": title, ".agents/ci.ts": `import { readFileSync } from "node:fs"\nimport { deploying } from ${JSON.stringify(new URL("./projects.ts", import.meta.url).href)}
      ${code}\nconst project = deploying({ ...${JSON.stringify(more)}, title: readFileSync("question.txt", "utf8") })("/dev/null")
      export const { build, deploy, smoke } = project\nexport default project.default\n` });
    await git("add", "-A"); await git("commit", "--allow-empty", "-qm", "a commit");
  };
  const asked = async (answer?: string, ...flags: ReadonlyArray<string>) => {
    const { stdout, stderr } = await execute(process.execPath, [cli, "run", "--format=text", ...flags], { cwd, env: { PATH, HOME: folder, NO_COLOR: "1", NODE_COMPILE_CACHE, EFFECT_CI_NO_LOCAL: "1", CLOUDFLARE_ACCOUNT_ID: !answer && change.account || "0", ...(answer ? { EFFECT_CI_APPROVAL: answer } : {}) } }).catch((error: { stdout: string; stderr: string }) => error);
    return / waits for approval|(approved|rejected) via | was rejected/.test(stdout + stderr);
  };
  try {
    await git("init", "-q", "-b", "main"); await save(first, project);
    if (yes.branch) await git("checkout", "-qb", yes.branch);
    const runs = [await asked(yes.says ?? "approved")];
    if (yes.branch) await git("checkout", "-q", "main");
    if (meanwhile) { await save(other, project); runs.push(await asked(meanwhile.says)); }
    if (!last.same) await save(now, projectNow, change.code);
    if (change.ignored) write(cwd, { "ignored.txt": change.ignored });
    return [...runs, await asked(undefined, ...last.flags ?? [])];
  } finally { rmSync(folder, { recursive: true, force: true }); }
};

/** Where the last run asks, or doesn't, by where it ran and where the question stands. Each run before it has to ask. */
export type Then = "asks again" | "goes on unasked" | "nobody was asked the first time";
export const askedAgain = async (row: Again): Promise<Readonly<Record<string, Then>>> => Object.fromEntries((await Promise.all((["a host", "a laptop"] as const).flatMap(on =>
  (["before the deploy", "in the deploy"] as const).filter(asks => on === (row.only?.on ?? on) && asks === (row.only?.asks ?? asks)).map(async asks => {
    const runs = await (on === "a host" ? onAHost : onALaptop)(row, asks), last = runs.at(-1)!;
    return [`on ${on}, the question ${asks}`, !runs.slice(0, -1).every(Boolean) ? "nobody was asked the first time" : last ? "asks again" : "goes on unasked"] satisfies [string, Then];
  })))));
