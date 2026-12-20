// Recorded `effect-ci push` lines, shown with the `ci` alias and placeholder names.
// The run is real; only the long account hostname, bench namespace and SHAs are
// shortened so the line reads like your own push.
export const tidy = (text: string): string =>
  text
    .replace(/^\$ effect-ci /, "$ ci ")
    .replace(/ --delete-branch$/, "")
    .replace(/https:\/\/[0-9a-f]+\.artifacts\.cloudflare\.net\/git\/\S+/, "https://<account>.artifacts.cloudflare.net/git/<namespace>/my-app.git")
    .replace(/artifacts-effect-ci-paired-([0-9a-f]{7})[0-9a-f]+/, "artifacts-my-app-$1")
    .replace(/HEAD -> bench\/\S+/, "HEAD -> my-branch")

export const replayLines = (lines: ReadonlyArray<ReadonlyArray<unknown>>) =>
  lines.map(([at, text]) => ({ text: tidy(String(text)), at: Math.round(Number(at) * 1000) }))

// Only the lines that carry the point, at the times they were printed: the command,
// the wait for a runner, each setup phase, each check and the result. The runner's own
// diagnostics, Git transfer lines and flags are left out.
const signal = /^(✓ (Merged|checks succeeded|These files|Workflow completed)|GitHub CI · |checks · runner|▸ Run )/
export const signalLines = (lines: ReadonlyArray<ReadonlyArray<unknown>>) =>
  replayLines(lines)
    .filter((line, index) => index === 0 || signal.test(line.text))
    .map(line => ({ ...line, text: line.text
      .replace(/^GitHub CI · push · /, "")
      .replace(/^checks · /, "")
      .replace(/^▸ Run (?:[\w-]+\/)?([\w-]+)@v\d+/, "▸ $1")
      .replace(/^▸ action-setup$/, "▸ setup pnpm")
      .replace(/^▸ setup-node$/, "▸ setup node")
      .replace(/^▸ Run pnpm (?:run )?/, "▸ ")
      .replace(/^▸ install .*/, "▸ install") }))
