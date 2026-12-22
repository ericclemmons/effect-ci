# Effect CI

> **Prototype.** I'm using this to try out CI ideas.

[Walkthrough](./examples/demo/README.md) · [Ecosystem](./examples/ECOSYSTEM.md) ·
[Examples](./examples/README.md) · [Reference](./packages/ci/README.md)

## Features

| Feature | Try it |
| --- | --- |
| ✅ Existing package scripts | [Run without a workflow](./examples/zero-config) |
| ✅ Human and agent output | [Text, JSON, and Mermaid](./examples/demo/README.md#3-zero-config-tasks) |
| ✅ Local and remote execution | [Choose where checks run](./examples/demo/README.md#5-self-host) |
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

Node 24.11+ or 26+ and Git:

```sh
npm install --global effect-ci cf
```

Run it again to update. With pnpm:

```sh
pnpm add --global effect-ci cf --allow-build=workerd --config.minimum-release-age=0
```

`cf` needs `workerd`'s install script, and pnpm otherwise skips releases under a day old.

`ci` is Effect CI. In a project that installs `effect-ci`, the global `ci` runs
the project's copy. `cf` is the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/),
for signing in and deploying.

## Try it locally

In any project:

```sh
ci list           # package.json scripts and Vite+ tasks become actions
ci run build
```

To write a workflow, add the SDK (`npm install -D effect-ci`) and default-export a
`CI.on({ Push, MergeQueue })` from `.agents/ci.ts`: `import * as CI from "effect-ci"`. Helpers can
live anywhere, such as `.agents/ci/actions.ts`.

## Run CI on your own Cloudflare host

One command deploys a host to your Cloudflare account, behind Cloudflare Access
([self-hosting](./apps/effect-ci/SELF-HOST.md)). No clone, no Docker:

```sh
cf auth login
ci setup                     # deploys, then signs you in (ci login)
ci push                      # in your app's Git repository
```

Rerun `ci setup` to update the host. See the self-hosting guide for backups and teardown.

[Start the walkthrough](./examples/demo/README.md). No accounts needed for the local steps.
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
