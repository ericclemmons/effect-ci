// Plays the scenes of ../../domain/approvals on a host, and as `ci run` on a laptop.
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { asksAgain, Scene } from "../../domain/approvals/scenes.ts";
import { folderWith, host, write, type Files } from "./host.ts";
import { asking, deploying, type Ships } from "./projects.ts";

/** What an outsider sees after each line. */
export const played = async ({ happens, ...project }: Scene) => {
  const { push, commit } = host(), [[first], ...rest] = happens as ReadonlyArray<readonly [string]>, told: string[][] = [[first!]];
  let gone = false;
  /** On to the next answer. When the scene has no more to say, nobody says anything. */
  const answer = (): string | undefined => {
    const [what] = rest[told.length - 1] ?? [];
    if (what === undefined) return undefined;
    told.push([what]);
    if (what === "a newer commit lands") commit({ "app.txt": "2" });
    if (what === "its machine is lost") gone = true;
    return what === "yes" ? "approved" : what === "no" ? "rejected" : what === "something unclear" ? "maybe" : what === "7 days go by" ? undefined : answer();
  };
  const { failure } = await push(asking(project), { "app.txt": "1" }, { answer, tell: what => told.at(-1)!.push(what), lost: () => { const was = gone; gone = false; return was; } });
  told.at(-1)!.push(failure ? "it is red" : "it is green");
  return told;
};

type Again = (typeof asksAgain)[string];
/** The project's files at the yes, and now. */
const filesOf = ({ changed }: Again) => {
  const first = { "build.txt": "1", "app.txt": "1", "smoke.txt": "1", "README.md": "1", "limits.txt": "1", ".gitignore": "ignored.txt\n.effect-ci\n" }, now: Record<string, string> = { ...first };
  for (const what of changed) if (what in now) now[what] = "2"; else if (what === "a file the deploy's code reads") now["limits.txt"] = "2"; else if (what === "what is built before the question") now["build.txt"] = "2";
  return { first, now, other: { ...first, "app.txt": "other" } };
};
const projectsOf = ({ changed, deploy, theYes }: Again, asks: Ships["asks"]) => {
  const project = (title: string): Ships => ({ title, asks, untraced: deploy === "can't be traced", always: deploy === "always runs", fails: theYes === "let a deploy go that failed" });
  return { first: project("Ship it?"), now: project(changed.includes("the question") ? "Ship 2.0?" : "Ship it?") };
};
/** Whether somebody was asked, each time it ran. */
type Asked = ReadonlyArray<boolean>;

const onAHost = async (row: Again, asks: Ships["asks"]): Promise<Asked> => {
  const { push } = host(), files = filesOf(row), projects = projectsOf(row, asks), { changed, between, theYes } = row, runs: Array<Awaited<ReturnType<typeof push>>> = [];
  runs.push(await push(deploying(projects.first), files.first, { answer: () => theYes === "was a no" ? "rejected" : "approved",
    ...(theYes === "came on another branch" ? { branch: "feature", lands: false } : theYes === "came for a commit that never landed" ? { lands: false } : theYes === "came in a scheduled run" ? { scheduled: true } : {}) }));
  if (between) runs.push(await push(deploying(projects.first), files.other, { answer: () => between === "a yes" ? "approved" : between === "a no" ? "rejected" : undefined }));
  runs.push(await push(deploying(projects.now), files.now, { answer: () => "approved", force: row.run === "is forced", same: row.run === "is another one of the same commit", queued: row.run === "is the merge queue's",
    ...(changed.includes("the deploy's secret") ? { secret: "two" } : {}), ...(changed.includes("the account it deploys to") ? { account: "f" } : {}), ...(changed.includes("effect-ci's version") ? { version: "1.2.4" } : {}) }));
  return runs.map(({ asked }) => asked.length > 0);
};

const execute = promisify(execFile), cli = fileURLToPath(new URL("../../../../packages/cli/src/effect-ci.ts", import.meta.url)), { PATH } = process.env;
const onALaptop = async (row: Again, asks: Ships["asks"]): Promise<Asked> => {
  const files = filesOf(row), projects = projectsOf(row, asks), folder = folderWith({ "ignored.txt": "1" }), cwd = join(folder, "app");
  const git = (...args: ReadonlyArray<string>) => execute("git", ["-c", "user.name=ada", "-c", "user.email=ada@example.invalid", ...args], { cwd, env: { PATH } });
  const save = async (now: Files, { title, ...more }: Ships, code = "") => {
    write(cwd, { ...now, "question.txt": title, ".agents/ci.ts": `import { readFileSync } from "node:fs"\nimport { deploying } from ${JSON.stringify(new URL("./projects.ts", import.meta.url).href)}
      ${code}\nconst project = deploying({ ...${JSON.stringify(more)}, title: readFileSync("question.txt", "utf8") })("/dev/null")
      export const { build, deploy, smoke } = project\nexport default project.default\n` });
    await git("add", "-A"); await git("commit", "--allow-empty", "-qm", "a commit");
  };
  const asked = async (answer?: string, ...flags: ReadonlyArray<string>) => {
    const { stdout, stderr } = await execute(process.execPath, [cli, "run", "--format=text", ...flags], { cwd, env: { PATH, HOME: folder, NO_COLOR: "1", EFFECT_CI_NO_LOCAL: "1", CLOUDFLARE_ACCOUNT_ID: !answer && row.changed.includes("the account it deploys to") ? "f" : "0", ...(answer ? { EFFECT_CI_APPROVAL: answer } : {}) } }).catch((error: { stdout: string; stderr: string }) => error);
    return / waits for approval|(approved|rejected) via | was rejected/.test(stdout + stderr);
  };
  try {
    await git("init", "-q", "-b", "main"); await save(files.first, projects.first);
    if (row.theYes === "came on another branch") await git("checkout", "-qb", "feature");
    const runs = [await asked(row.theYes === "was a no" ? "rejected" : "approved")];
    if (row.theYes === "came on another branch") await git("checkout", "-q", "main");
    if (row.between) { await save(files.other, projects.first); runs.push(await asked("approved")); }
    if (row.run !== "is another one of the same commit") await save(files.now, projects.now, row.changed.includes("what ci.ts says") ? "// Changed." : "");
    if (row.changed.includes("a file Git ignores")) write(cwd, { "ignored.txt": "2" });
    return [...runs, await asked(undefined, ...(row.run === "is forced" ? ["--force"] : []))];
  } finally { rmSync(folder, { recursive: true, force: true }); }
};

/** Where the last run asks, or doesn't, by where it ran and where the question stands. Each run before it has to ask. */
export const askedAgain = async (row: Again): Promise<Readonly<Record<string, string>>> => Object.fromEntries((await Promise.all((["a host", "a laptop"] as const).flatMap(on =>
  (["before the deploy", "in the deploy"] as const).filter(asks => on === (row.only?.on ?? on) && asks === (row.only?.asks ?? asks)).map(async asks => {
    const runs = await (on === "a host" ? onAHost : onALaptop)(row, asks), last = runs.at(-1)!;
    return [`on ${on}, the question ${asks}`, !runs.slice(0, -1).every(Boolean) ? "nobody was asked the first time" : last ? "asks again" : "goes on unasked"] as const;
  })))));
