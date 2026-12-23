# Effect CI

> **Prototype.** I'm using this to try out CI ideas.

[Walkthrough](./examples/walkthrough/README.md) · [Ecosystem](./examples/ECOSYSTEM.md) ·
[Examples](./examples/README.md) · [Reference](./packages/ci/README.md)

## Features

| Feature | Try it |
| --- | --- |
| ✅ Existing package scripts | [Run without a workflow](./examples/zero-config) |
| ✅ Human and agent output | [Text, JSON, and Mermaid](./examples/walkthrough/README.md#3-zero-config-tasks) |
| ✅ Local and remote execution | [Choose where checks run](./examples/walkthrough/README.md#5-self-host) |
| ✅ Self-host in your Cloudflare account | [One command, behind Access](./apps/effect-ci/SELF-HOST.md) |
| ✅ Task caching | [Vite+](./examples/vite-plus-cache) · [Turborepo](./examples/turborepo-cache) |
| ✅ Signed check reuse | [Reuse verified checks](./examples/verification-evidence) |
| ✅ Shared prerequisites and parallel work | [Exported actions](./examples/exported-actions) · [Isolated fan-out](./examples/snapshot-fanout) |
| ✅ GitHub checks | [GitHub](./examples/GITHUB.md) |
| ✅ Change-aware approval | [Approve safe changes](./examples/small-change) |
| ✅ Credentials outside workloads | [Outbound authentication](./examples/secret-outbound) · [OIDC](./examples/oidc-cf) |
| ✅ Previews and controlled releases | [Release recipes](./examples/README.md#control-failures-and-releases) |
| ✅ Repair experiments | [Propose a fix](./examples/flue-repair) |

## Install

Node 22.19+ and Git:

```sh tab="npm"
npm i -g cf effect-ci
```

```sh tab="pnpm"
pnpm add -g effect-ci cf --allow-build=workerd --config.minimum-release-age=0
```

Run it again to update.

`ci` is Effect CI. In a project that installs `effect-ci`, the global `ci` runs
the project's copy. `cf` is the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/),
for signing in and deploying.

## Try it locally

In any project:

```sh
ci list           # package.json scripts and Vite+ tasks become actions
ci run build
ci plan deploy    # "npm run build && cf deploy" is two steps: build, then deploy
ci plan build     # in a Turborepo, its own tasks: web#build waits for core#build
```

To write a workflow, add the SDK (`npm i -D effect-ci`) and default-export a
`CI.on({ Push, MergeQueue })` from `.agents/ci.ts`: `import * as CI from "effect-ci"`. Helpers can
live anywhere, such as `.agents/ci/actions.ts`.

With pnpm 11 or later, first add this to `pnpm-workspace.yaml`:

```yaml
minimumReleaseAgeExclude:
  - effect-ci
```

pnpm skips versions less than a day old. Without this, you get an older
`effect-ci`, and your workflow can fail with `CI.on is not a function`; or a
locked newer one fails with `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`.

## Run CI on your own Cloudflare host

One command deploys a host to your Cloudflare account, behind Cloudflare Access
([self-hosting](./apps/effect-ci/SELF-HOST.md)). No clone, no Docker:

```sh
cf auth login
ci setup                     # deploys, then signs you in (ci login)
ci push                      # in your app's Git repository
```

To update the host, run the install again, then `ci setup`. See the self-hosting guide for backups and teardown.

[Start the walkthrough](./examples/walkthrough/README.md). No accounts needed for the local steps.
Starting fresh? Scaffold [the walkthrough's app](./examples/vite-react-cloudflare/README.md):

```sh
pnpx tiged ericclemmons/effect-ci/examples/vite-react-cloudflare my-app
```

Already have an app? [Run its package scripts](./examples/zero-config/README.md) without a workflow.

> [!IMPORTANT]
> Existing Cloudflare Vite+ app? Wrap its plugins in `lazyPlugins(() => [...])`
> in `vite.config.ts`. Otherwise `vp lint`, `vp fmt` and `vp check` delete
> `.cloudflare/output`, and lint running beside the build loses its output.
> See [existing apps](./examples/zero-config/README.md#existing-cloudflare-vite-apps).

## Guides

[GitHub](./examples/GITHUB.md) · [Self-hosting](./apps/effect-ci/SELF-HOST.md) · [Demo host](./apps/effect-ci/DEMO-HOST.md) ·
[Ecosystem](./examples/ECOSYSTEM.md) · [Execution evidence](./examples/COVERAGE.md)

## Reference

[CLI](./packages/cli/README.md) · [SDK](./packages/ci/README.md)

## Development

[Repository wiring](./apps/docs/LABORATORY.md) · [Documentation authoring](./apps/docs/README.md) · [Effect validation](./scripts/README.md)
