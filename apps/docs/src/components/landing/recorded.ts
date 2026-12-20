// Recorded `effect-ci push` lines, shown with the `ci` alias and placeholder names.
// The run is real; only the long account hostname, bench namespace and SHAs are
// shortened so the line reads like your own push.
export const tidy = (text: string): string =>
  text
    .replace(/^\$ effect-ci /, "$ ci ")
    .replace(/https:\/\/[0-9a-f]+\.artifacts\.cloudflare\.net\/git\/\S+/, "https://<account>.artifacts.cloudflare.net/git/<namespace>/my-app.git")
    .replace(/artifacts-effect-ci-paired-([0-9a-f]{7})[0-9a-f]+/, "artifacts-my-app-$1")
    .replace(/HEAD -> bench\/\S+/, "HEAD -> my-branch")

export const replayLines = (lines: ReadonlyArray<ReadonlyArray<unknown>>) =>
  lines.map(([at, text]) => ({ text: tidy(String(text)), at: Math.round(Number(at) * 1000) }))
