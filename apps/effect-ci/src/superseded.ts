/** The commit whose run has the check that `message`, a failed run's own error, says was cancelled (branch-supersede.ts).
 * A run fails with that only when none of its checks failed (standalone-program.ts), so nothing is broken. */
export const supersededBy = (message: unknown): string | undefined => {
  const marker = "[effect-ci-command-error-v1]", at = typeof message === "string" ? message.lastIndexOf(marker) : -1;
  if (at < 0) return undefined;
  try {
    // The runner's own line, the last one: what the command printed comes before it.
    const error = JSON.parse((message as string).slice(at + marker.length).trim()) as { readonly exitCode?: number; readonly output?: { readonly stderr?: string } };
    return error.exitCode === 130 ? /^effect-ci: superseded by ([0-9a-f]+):/m.exec(error.output?.stderr ?? "")?.[1] : undefined;
  } catch { return undefined; }
};
