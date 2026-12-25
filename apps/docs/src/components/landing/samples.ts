// Code that stands on the page next to what it does. Each file type-checks against effect-ci; the one mistake
// in \`typo\` is there on purpose, and the page shows the compiler's own words for it (TypedCode.astro).
// A line that has to wrap keeps `${{ … }}` in one piece.
export const yaml = `name: CI
on:
  push:
  merge_group:

jobs:
  lint:
    if: github.ref != 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { cache: npm }
      - run: npm ci
      - run: npm run lint

  build:
    if: github.ref != 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { cache: npm }
      - run: npm ci
      - run: npm run build

  deploy:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { cache: npm }
      - run: npm ci
      - run: npm run build
      - run: npm run deploy
        env:
          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}`.replace(/\$\{\{ (\S+) \}\}/g, "${{\u00a0$1\u00a0}}")
export const typo = `// @errors: 2552
import * as CI from "effect-ci"

const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("npm run lint")
})

const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  return yield* workspace.exec("npm run build")
})

const deploy = CI.step("deploy", function* () {
  const workspace = yield* build

  yield* CI.env("CLOUDFLARE_API_TOKEN")
  yield* workspace.exec("npm run deploy")
})

const checks = CI.all([lint, build])

export default CI.on({
  MergeQueue: checks,
  Push: ({ branch }) => branch === "main" ? deploy : check,
}).pipe(CI.provide(CI.mergeQueue()))`
/** The same file without its mistake. */
export const fixed = typo.replace("// @errors: 2552\n", "").replace(": check,", ": checks,")
const bigger = `.pipe(Effect.provide(CI.container({ memory: "8 GiB" })))`
export const sizes = `import * as CI from "effect-ci"
import { Effect } from "effect"

const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("pnpm lint")
})

const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace

  return yield* workspace.exec("pnpm build")
})

const browser = CI.step("browser", function* () {
  const workspace = yield* build

  yield* workspace.exec("pnpm playwright test")
})${bigger}

export default CI.on({ Push: CI.all([lint, browser]) })`
export const whole = `import * as CI from "effect-ci"
import { Effect } from "effect"

const test = CI.step("test", function* () {
  const workspace = yield* CI.workspace

  yield* workspace.exec("pnpm vitest run")
})${bigger}

export default CI.on({ Push: test, MergeQueue: test })
  .pipe(CI.provide(CI.mergeQueue()))`
export const sharded = `import * as CI from "effect-ci"
import { Effect } from "effect"

const tests = CI.all([1, 2, 3, 4].map(n =>
  CI.step(\`test \${n} of 4\`, function* () {
    const workspace = yield* CI.workspace

    yield* workspace.exec(\`pnpm vitest run --shard=\${n}/4\`)
  })
))${bigger}

export default CI.on({ Push: tests, MergeQueue: tests })
  .pipe(CI.provide(CI.mergeQueue()))`
export const secret = `import * as CI from "effect-ci"

export const announce = CI.step("announce", function* () {
  const workspace = yield* CI.workspace

  yield* CI.env("API_TOKEN")
  yield* workspace.exec(\`curl \\
  "https://api.example.com/deploys?key=$API_TOKEN" \\
  -H "Authorization: Bearer $API_TOKEN"\`)
})

export default CI.on({ Push: announce })`
