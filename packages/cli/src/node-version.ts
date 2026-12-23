// First import of the bin: an older Node.js says what it needs in one line, before anything else loads.
export const nodeTooOld = (version: string): string | undefined =>
  Number(version.split(".")[0]) >= 24 ? undefined
    : `effect-ci needs Node.js 24 or newer; this is Node.js ${version}. In GitHub Actions, add \`- uses: actions/setup-node@v7\` with \`node-version: 24\` before it.`

const tooOld = nodeTooOld(process.versions.node)
if (tooOld) {
  console.error(tooOld)
  process.exit(1)
}
