/** What a push shows of a check that failed: how it ended, and why (failure-lines.ts). */
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import { failureLines } from "./failure-lines.ts";
import type { CheckFailure } from "./run-events.ts";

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
