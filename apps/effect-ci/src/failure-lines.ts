/**
 * The lines of a failed command's output that say why it failed. Its whole output can be megabytes, most of
 * it passing tests and what the code under test printed. The run page loads this too, so it needs nothing of the host's.
 */
import { namesFailure, plainText, unprefixed } from "@effect-ci/ci/command-diagnostics";

const maxLines = 60, maxLineLength = 300, maxCharacters = 8000;

/** pnpm's progress: redrawn counters and the bar of `+`s. What it installed, and its errors, stay. */
export const installChatter = (line: string) =>
  /^(Progress: resolved \d+|Packages: [+-]\d+|[+-]{8,}\s*$)/.test(line.split("\r").at(-1)!.trim()) || /^Progress: resolved \d+/.test(line);

/** A stream's lines as text: no colors, no redrawn progress, no `  test web │ ` before each, no passed tests. */
const linesOf = (stream: string): ReadonlyArray<string> => plainText(stream).split("\n")
  .map(line => unprefixed(line.replace(/\r+$/, "").split("\r").at(-1)!).trimEnd())
  .filter(line => line.trim() && !/^npm (warn|notice)/.test(line) && !installChatter(line) && !/^\s*[✓√] /.test(line)
    // How the CLI in the Container drew the step itself.
    && !/^[×●○] .* {2}(failed|canceled)$/.test(line));

/** The lines that say what failed: each line that names a failure with what follows it, and the end. */
const picked = (lines: ReadonlyArray<string>, end: number, room: number): ReadonlyArray<string> => {
  const keep = new Set<number>(), names = lines.flatMap((line, at) => namesFailure(line) ? [at] : []);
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
  const naming = streams.map(lines => lines.some(line => namesFailure(line)));
  let left = maxCharacters;
  return streams.flatMap((lines, index) => picked(lines, naming[index] ? 12 : naming[1 - index] ? 8 : 20, maxLines / 2))
    .map(line => line.slice(0, maxLineLength)).filter(line => (left -= line.length + 1) >= 0);
};

/** The one line that says most about a failure: the first that names one, or how its command ended. */
export const firstError = (lines: ReadonlyArray<string>): string | undefined => {
  const ended = (line: string) => /^Error \[CI_\w+\]: Command failed/.test(line);
  // npm says that a workspace's script failed before that script's own output. A plain `Error:` is what `throw new Error()` prints.
  const names = (line: string) => namesFailure(line) && !/^npm error Lifecycle script/.test(line) || /^\s*Error: \S/.test(line);
  return (lines.find(line => names(line) && !ended(line)) ?? lines.find(ended))?.trim().slice(0, 200);
};

/** What a failed run or step says, for people. */
export const errorLines = (message: string): string[] => {
  // A failed command's error is a JSON line (stepId, command, output): show its output, not the JSON.
  // Before that line comes the command's own text (the host's install is a 20-line script) and its stderr again.
  const failed = message.trim(), encoded = failed.indexOf("[effect-ci-command-error-v1]{");
  const text = (failed.startsWith("Command failed (") && encoded > 0 ? failed.slice(encoded) : failed).split("\n").map(line => {
    const json = line.match(/\[effect-ci-command-error-v1\](\{.*\})\s*$/)?.[1];
    if (!json) return line;
    try {
      const error = JSON.parse(json) as { stepId?: string; exitCode?: number; output?: { stdout?: string; stderr?: string } };
      const printed = [error.output?.stderr ?? "", error.output?.stdout ?? ""].join("\n");
      return [`${error.stepId ?? "step"} failed (exit ${error.exitCode ?? "?"})`,
        ...(printed.split("\n").length <= 30 ? [printed] : failureLines({ stdout: error.output?.stdout ?? "", stderr: error.output?.stderr ?? "" }))].join("\n");
    } catch { return line; }
  }).join("\n");
  return text.split("\n").filter(line => line.trim() && !/^npm (warn|notice)/.test(unprefixed(line)) && !installChatter(line)).slice(-70);
};
