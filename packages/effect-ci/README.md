# effect-ci

Typed CI workflows you run locally, from coding agents, or on your own
Cloudflare-hosted Effect CI.

pnpm waits a day before it installs a new release. `effect-ci` publishes
often, so exempt it first, in your project or per command:

```sh
pnpm config set --location=project --json minimumReleaseAgeExclude '["effect-ci"]'
pnpm add -D effect-ci@latest
pnpm exec effect-ci list        # package.json scripts / Vite+ tasks become actions
pnpm exec effect-ci run build
# or, without installing:
pnpx --config.minimumReleaseAgeExclude=effect-ci effect-ci@latest list
```

Authored workflows import the SDK from this package:

```ts
// .cloudflare/ci/workflow.ts
import * as CI from "effect-ci"

export const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source
  return () => source.checkout()
})

export const build = CI.action("build", () => function* () {
  const workspace = yield* checkout()
  const installed = yield* workspace.exec("pnpm install --frozen-lockfile", { cache: false })
  return yield* installed.exec("pnpm build")
})

export default CI.workflow("app", function* () {
  return yield* build()
})
```

## Remote host

```sh
pnpm exec effect-ci login https://effect-ci.<you>.workers.dev   # cf access login; remembers the host
pnpm exec effect-ci push                                        # push HEAD to Cloudflare Artifacts and follow the run
```

The host comes from `EFFECT_CI_REMOTE_URL` (shell, `.env`, `.env.local`), then
the host saved by `effect-ci login` (`~/.config/effect-ci/config.json`).
`login` uses the [`cf` CLI](https://www.npmjs.com/package/cf) (`cf access login`
/ `cf access token`) and falls back to `cloudflared` when `cf` is not installed.

Agents skip the browser with an Access service token:

```sh
CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… pnpm exec effect-ci push --format=json
```

Requires Node.js 24 or newer.
