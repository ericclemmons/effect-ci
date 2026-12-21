// The plan sandbox's `node:child_process`: a plan that runs a command depends on more than the commit.
import { refuse } from "./plan-files.ts";
const command = (name: string) => (first: unknown): never => refuse(`runs a command as it plans (${name} ${String(first).slice(0, 80)})`);
export const [exec, execFile, execFileSync, execSync, fork, spawn, spawnSync, ChildProcess] =
  ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync", "ChildProcess"].map(command);
export default { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync, ChildProcess };
