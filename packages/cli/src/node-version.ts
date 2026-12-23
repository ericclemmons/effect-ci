// First import of the bin: an older Node.js says what it needs in one line, before anything else loads.
// 22.19: Node.js loads a project's ci.ts from 22.18 (type stripping without a flag), and the cf CLI needs 22.19.
export const nodeTooOld = (version: string): string | undefined => {
  const [major = 0, minor = 0] = version.split(".").map(Number)
  return major > 22 || (major === 22 && minor >= 19) ? undefined
    : `effect-ci needs Node.js 22.19 or newer; this is Node.js ${version}. In GitHub Actions, add \`- uses: actions/setup-node@v7\` with \`node-version: 24\` before it.`
}

const tooOld = nodeTooOld(process.versions.node)
if (tooOld) {
  console.error(tooOld)
  process.exit(1)
}
