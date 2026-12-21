// Test support: a command with a deadline that really ends. Git's children (git-remote-http,
// send-pack) hold its output pipes, so killing git alone never closes them: the command gets a
// process group of its own, and the deadline names what hung, kills the group, and answers.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

export interface Finished { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly output: string; readonly timedOut: boolean }

const read = (path: string) => { try { return readFileSync(path, "utf8").trim(); } catch { return "?"; } };

/** The processes of `group`: names, state, CPU time and what they wait in. Never their arguments or
 * environment (a live target's sign-in is in both). */
export const processGroup = (group: number): string => {
  try {
    if (process.platform !== "linux") return execFileSync("ps", ["-axo", "pgid,pid,ppid,stat,etime,time,rss,ucomm"], { encoding: "utf8" })
      .split("\n").filter((line, index) => index === 0 || Number.parseInt(line, 10) === group).join("\n");
    // The images have no `ps`.
    return readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).flatMap(pid => {
      const [, name, rest] = read(`/proc/${pid}/stat`).match(/^\d+ \((.*)\) (.*)$/s) ?? [];
      const fields = rest?.split(" ") ?? [];
      return Number(fields[2]) === group
        ? [`pid ${pid} ppid ${fields[1]} state ${fields[0]} cpu ${Number(fields[11]) + Number(fields[12])} ticks wchan ${read(`/proc/${pid}/wchan`)} ${name}`] : [];
    }).join("\n");
  } catch (error) { return `no process state: ${String(error)}`; }
};

/** Run `command`; past `timeoutMs` its whole process group is killed and the output says what hung.
 * `label`: how a report names the command (without its settings, which may sign in). */
export const runWithDeadline = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number | undefined; readonly label?: string; readonly onOutput?: ((output: string, child: ChildProcessWithoutNullStreams) => void) | undefined }) =>
  new Promise<Finished>(resolve => {
    const child = spawn(command, args, { cwd: options.cwd, detached: true, ...(options.env ? { env: options.env } : {}) });
    let stdout = "", stderr = "", output = "", settled = false;
    const finish = (status: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr, output, timedOut });
    };
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      output += `\n[timed out after ${options.timeoutMs} ms: ${options.label ?? command}]\n${processGroup(child.pid!)}`;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone already */ }
      child.stdout.destroy();
      child.stderr.destroy();
      finish(null, true);
    }, options.timeoutMs);
    child.stdout.on("data", chunk => { stdout += chunk; output += chunk; options.onOutput?.(output, child); });
    child.stderr.on("data", chunk => { stderr += chunk; output += chunk; options.onOutput?.(output, child); });
    child.on("error", error => { output += String(error); finish(null, false); });
    child.on("close", status => finish(status, false));
  });
