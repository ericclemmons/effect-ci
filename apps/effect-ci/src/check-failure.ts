/**
 * What a push shows of a check that failed: how it ended, and the lines of its output that say why. Its
 * whole output can be megabytes, most of it passing tests and what the code under test printed.
 */
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";

/** How a failed check ended, and why, for people. */
export interface CheckFailure {
  /** The command's exit code. Absent: it never gave one. */
  readonly exitCode?: number;
  readonly lines: ReadonlyArray<string>;
}

const maxLines = 60, maxLineLength = 300, maxCharacters = 8000;

/** pnpm's progress: redrawn counters and the bar of `+`s. What it installed, and its errors, stay. */
export const installChatter = (line: string) =>
  /^(Progress: resolved \d+|Packages: [+-]\d+|[+-]{8,}\s*$)/.test(line.split("\r").at(-1)!.trim()) || /^Progress: resolved \d+/.test(line);

/** A stream's lines as text: no colors, no redrawn progress, no `  test web │ ` before each, no passed tests. */
const linesOf = (stream: string): ReadonlyArray<string> => CIInternal.plainText(stream).split("\n")
  .map(line => CIInternal.unprefixed(line.replace(/\r+$/, "").split("\r").at(-1)!).trimEnd())
  .filter(line => line.trim() && !/^npm (warn|notice)/.test(line) && !installChatter(line) && !/^\s*[✓√] /.test(line)
    // How the CLI in the Container drew the step itself.
    && !/^[×●○] .* {2}(failed|canceled)$/.test(line));

/** The lines that say what failed: each line that names a failure with what follows it, and the end. */
const picked = (lines: ReadonlyArray<string>, end: number, room: number): ReadonlyArray<string> => {
  const keep = new Set<number>(), names = lines.flatMap((line, at) => CIInternal.namesFailure(line) ? [at] : []);
  const last = Math.min(end, room);
  for (let at = Math.max(0, lines.length - last); at < lines.length; at++) keep.add(at);
  // The first failures in full; of the others, their names, as long as there is room.
  for (const at of names) for (let line = at; line < Math.min(at + 15, lines.length) && keep.size < room - 10; line++) keep.add(line);
  for (const at of names) if (keep.size < room) keep.add(at);
  const shown = [...keep].sort((a, b) => a - b);
  return shown.flatMap((at, index) => index > 0 && shown[index - 1]! < at - 1 ? ["…", lines[at]!] : [lines[at]!]);
};

/** The lines of a failed command's output that say why it failed: errors first, then its normal output. */
export const failureLines = (output: { readonly stdout: string; readonly stderr: string }): ReadonlyArray<string> => {
  const streams = [linesOf(output.stderr), linesOf(output.stdout)];
  if (streams[0]!.length + streams[1]!.length <= 20) return streams.flat().map(line => line.slice(0, maxLineLength));
  const naming = streams.map(lines => lines.some(line => CIInternal.namesFailure(line)));
  let left = maxCharacters;
  return streams.flatMap((lines, index) => picked(lines, naming[index] ? 12 : naming[1 - index] ? 8 : 20, maxLines / 2))
    .map(line => line.slice(0, maxLineLength)).filter(line => (left -= line.length + 1) >= 0);
};

/** The one line that says most about a failure: the first that names one, or how its command ended. */
export const firstError = (lines: ReadonlyArray<string>): string | undefined => {
  const ended = (line: string) => /^Error \[CI_\w+\]: Command failed/.test(line);
  // npm says that a workspace's script failed before that script's own output. A plain `Error:` is what `throw new Error()` prints.
  const names = (line: string) => CIInternal.namesFailure(line) && !/^npm error Lifecycle script/.test(line) || /^\s*Error: \S/.test(line);
  return (lines.find(line => names(line) && !ended(line)) ?? lines.find(ended))?.trim().slice(0, 200);
};

/** Why an image's build failed, in one line: the last one its own commands printed that names a failure, or npm's first
 * (it ends with where its log is). What Docker says after it names only the command. Every check that installs shows
 * it, from its environment: no login or token of an address, and no character an environment can't hold. */
export const buildFailure = (error: unknown): string => {
  const { lines } = checkFailure(error), printed = lines.flatMap(line => /^#\d+ [\d.]+ (.*\S)/.exec(line)?.[1] ?? [])
    .filter(line => !/^npm error (code|errno|syscall|path) |^npm error A complete log of this run/.test(line));
  // pnpm 12 draws the cause below its error, over several lines: an address may be broken in two, its login too.
  const cause = printed.findIndex(line => /^\s*╰─▶ /.test(line));
  const why = printed.find(line => /^npm error \S/.test(line)) ?? (cause < 0 ? undefined : printed.slice(cause, cause + 3).join(" ").replace(/^\s*╰─▶ /, "").replace(/\s+/g, " ").replace(/\/\/.*/, "//…")) ?? printed.filter(line => CIInternal.namesFailure(line)).at(-1) ?? printed.at(-1) ?? lines.at(-1) ?? "it said nothing";
  // The last alternative: a login so long that its line was cut before the `@`.
  return why.replace(/\p{Cc}/gu, "").replace(/\/\/[^\s/]*@|\/\/[^\s/]{90,}$/g, "//…@").replace(/(\/\/[^\s?]*)\?\S*/g, "$1?…").slice(0, 200);
};

/** What a check's error says about how it failed. */
export const checkFailure = (error: unknown): CheckFailure => {
  if (error instanceof CI.CommandError) {
    const output = error.output ?? { stdout: "", stderr: error.details ?? "" };
    return { exitCode: CIInternal.ownExitCode(error.exitCode, output.stderr), lines: failureLines(output) };
  }
  const message = error instanceof Error ? error.message : String(error);
  // No result at all (`CommandExecutionError`, by its text: a stored one comes back as a plain error). The
  // command itself is a long script of the host's: only what may explain it helps.
  if (/Container command result unavailable/.test(message))
    return { lines: [/never retry automatically\. ([^\n]+)$/.exec(message)?.[1] ?? "Its Container stopped before the command ended."] };
  return { lines: failureLines({ stdout: "", stderr: message }) };
};
