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
const signal = /^(✓ (Merged|checks succeeded|These files|Workflow completed)|GitHub CI · |checks · runner|▸ Run |Done in .* using pnpm|\$ (oxlint|tsc|node --test|vite build)\b.* ○ cache miss)/
// Effect CI's own check lines, named like the package.json scripts they run.
const checkName: ReadonlyArray<[RegExp, string]> = [[/^\$ oxlint\b/, "lint"], [/^\$ tsc\b/, "typecheck"], [/^\$ node --test\b/, "test"], [/^\$ vite build\b/, "build"]]
export const signalLines = (lines: ReadonlyArray<ReadonlyArray<unknown>>) =>
  replayLines(lines)
    .filter((line, index) => index === 0 || signal.test(line.text))
    .map(line => {
      const check = checkName.find(([pattern]) => pattern.test(line.text))
      const miss = check && line.text.match(/○ cache miss: (.*?), executing/)
      return check && miss ? { ...line, text: `○ ${check[1]}: ${miss[1]}, runs` } : line
    })
    .map(line => ({ ...line, text: line.text
      .replace(/^\$ git push -u origin HEAD && gh pr create --fill$/, "$ gh pr create")
      .replace(/^Done in .* using pnpm.*/, "▸ install")
      .replace(/^GitHub CI · \w+ · /, "")
      .replace(/^checks · /, "")
      .replace(/^▸ Run (?:[\w-]+\/)?([\w-]+)@v\d+/, "▸ $1")
      .replace(/^▸ action-setup$/, "▸ setup pnpm")
      .replace(/^▸ setup-node$/, "▸ setup node")
      .replace(/^▸ Run pnpm (?:run )?/, "▸ ")
      .replace(/^▸ install .*/, "▸ install") }))
    .filter((line, index, all) => index === 0 || line.text !== all[index - 1]!.text)

// The recorded paired runs predate per-check receipts (#542): the host then reused a
// whole run by tree and printed one "These files already passed" line. Today each check
// runs in its own host container and prints, when a host-signed receipt matches its
// inputs, `<check>: verified by the receipt for host-run:<run>`. Captured 2026-12-20 from
// #664's end-to-end run (real CLI, real Vite+, the host's receipt code). Each check is
// shown in that format, at the time the recorded run reused them.
export const checks = ["lint", "typecheck", "test", "build"] as const
export const withReceipts = (lines: ReadonlyArray<{ text: string; at: number }>) =>
  lines.flatMap(line => /^✓ These files already passed in /.test(line.text)
    ? checks.map(check => ({ text: `◆ ${check}: verified by the receipt for host-run:<branch run>`, at: line.at }))
    : [line])
