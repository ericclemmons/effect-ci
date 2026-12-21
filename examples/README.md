# Examples

Start with [the walkthrough](./demo). Reference explains the SDK and CLI. Guides
cover setup and hosting; Examples lists runnable recipes. The API groups below
link to solutions that use each API. Entries within each group are alphabetical.

Install dependencies once at the repository root with `pnpm install`. Add the
unpublished CLI to your shell from that root:

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
```

Each example starts with `cd examples/...`. The CLI discovers its workflow there.

Start a new app from [the walkthrough's template](./vite-react-cloudflare), or
add Effect CI to [an existing app](./zero-config).

> [!IMPORTANT]
> Existing Cloudflare Vite+ app? Wrap its plugins in `lazyPlugins(() => [...])`
> in `vite.config.ts`. Otherwise `vp lint`, `vp fmt` and `vp check` delete
> `.cloudflare/output`, and lint running beside the build loses its output.
> See [existing apps](./zero-config/README.md#existing-cloudflare-vite-apps).

[Execution evidence](./COVERAGE.md) distinguishes local examples from verified hosted runs.

## CI.step

[API](../packages/ci/STEP.md)

- [Limit how long a build runs and how often it retries](./execution-policy)
- [Retry a flaky test automatically](./retry)
- [Run one check from the terminal](./exported-actions)
- [Undo a deploy if a later check fails](./rollback-compensation)

## CI.Approval

[API](../packages/ci/APPROVAL.md)

- [Approve a deploy in GitHub before it ships](./hitl-deploy)
- [Approve or reject a release in Slack](./cloudflare-hitl-release)
- [Ask for approval in the middle of a step](./approval-split)
- [Publish to npm with your npm 2FA as the approval](./npm-publish)

## CI.Artifact

[API](../packages/ci/ARTIFACT.md)

- [Use one job’s build output in another job](./portable-artifacts)

## CI.always

[API](../packages/ci/ALWAYS.md)

- [Skip steps that already passed with the same inputs](./verification-evidence)

## CI.Notifier

[API](../packages/ci/NOTIFIER.md)

- [Post each run to Slack and Discord](./notifications)

## Package managers

`yield* CI.workspace` checks out and runs the locked install (`npm ci`,
`pnpm install --frozen-lockfile`, …) once per run. For a custom install, run it
yourself with `workspace.exec(…)`.

- [Test and build a pnpm project](./node-pnpm)
- [Test and build an npm project](./node-npm)

## CI.image

[API](../packages/ci/IMAGE.md)

- [Add system tools to your CI image](./system-package)
- [Give one workflow its own Dockerfile](./customize-container)
- [Run Python builds on Cloudflare](./cloudflare-toolchain)

## CI.env and CI.secret

[API](../packages/ci/SECRET.md)

- [Pass a secret to a command with CI.env](./secure-secrets)

## CI.Source

[API](../packages/ci/SOURCE.md)

- [Build a Git commit stored in Cloudflare Artifacts](./artifacts-source)
- [Deploy only on pushes to main](./conditional-deploy)
- [Reuse a fixed set of files from a Durable Object](./durable-object-source)
- [Run CI on a specific GitLab commit](./gitlab-source)
- [Run CI on files from a private R2 bucket](./r2-source)
- [Switch between local files and a Git commit](./source-providers)

## CI.Toolchain

[API](../packages/ci/TOOLCHAIN.md)

- [Compare Turborepo build times with one or many containers](./turbo-split-bench)
- [Run CI with your project’s Node.js version](./node-version)
- [Run each Turborepo task as a separate CI job](./turbo-distributed)
- [Run Node.js and Python versions set in Mise](./mise-toolchain)

## CI.workflow

[API](../packages/ci/WORKFLOW.md)

- [Install once and run checks in parallel](./snapshot-fanout)
- [Report formatting issues without blocking CI](./optional-checks)
- [Test every combination of locale and currency](./matrix)

## CI.Workspace

[API](../packages/ci/WORKSPACE.md)

- [Restore workspace files after a temporary edit](./workspace)
- [Run CI locally without installing its tools](./local-container)
- [Skip a deploy when the built files are unchanged](./deploy-changed-output)

## Recipes

- [Add system tools to your CI image](./system-package)
- [Balance parallel jobs using past test times](./timing-aware-splitting)
- [Build and run your app’s Docker image in CI](./docker-in-docker)
- [Build and serve a static site in a Worker](./containerless-site)
- [Call a private API without giving the job a token](./secret-outbound)
- [Choose which folders CI caches or turn caching off](./cache-policy)
- [Deploy the backend before the frontend](./ordered-deploy)
- [Deploy with cf without storing a Cloudflare token](./oidc-cf)
- [Deploy with Wrangler without storing a Cloudflare token](./oidc-wrangler)
- [Format code in a Cloudflare Worker](./dynamic-worker-checks)
- [Give one workflow its own Dockerfile](./customize-container)
- [Keep unaffected checks running after a push](./supersede-by-inputs)
- [Merge your own PR when it meets team rules](./small-change)
- [Preinstall tools for every CI run](./custom-runner-image)
- [Propose a repair](./flue-repair)
- [Release the exact code you checked locally](./release-flywheel)
- [Rerun a failed check and the jobs that depend on it](./dependency-aware-reruns)
- [Resume a Cloudflare build from a saved step](./cloudflare-runner)
- [Retry failed steps without losing the original run](./immutable-attempts)
- [Reuse command results when files they read haven’t changed](./traced-cache)
- [Reuse downloaded packages across runs](./package-manager-cache)
- [Reuse Turborepo task results across runs](./turborepo-cache)
- [Reuse Vite+ build output across runs](./vite-plus-cache)
- [Review uncertain health](./health-mediated-approval)
- [Roll out with health checks](./health-mediated-release)
- [Run all Turborepo tasks in one workspace](./turbo-ci)
- [Run GitHub checks on Cloudflare](./github-cloudflare-ci)
- [Run one test suite across several jobs](./test-splitting)
- [Run package scripts without writing a workflow](./zero-config)
- [Run parallel checks with dependencies preinstalled](./image-fanout)
- [Run Python builds on Cloudflare](./cloudflare-toolchain)
- [Start a Vite+ React Worker](./vite-react-cloudflare)
- [Start CI from a deployment webhook](./deploy-hook)
- [Test an untrusted HTTP handler in isolation](./dynamic-project-checks)
- [Test and deploy a Cloudflare Worker](./workers-deploy)
- [Update your D1 database before deploying a Worker](./d1-migration)

Hosted credentials and service setup live in the [host guide](../apps/effect-ci/README.md).

The hosted runner discovers project workflows; basic recipes do not need separate
Workers or deployments. From this repository, run a recipe here with
`effect-ci run --workflow examples/node-npm/.agents/ci.ts`.
`effect-ci push` runs the pushed commit on your host, with the same commands. It
does not upload local edits or import recipes into the host Worker.
