# Execution evidence

## Recipes by feature

Choose a group by the job you need to solve. Within each group, simpler ingredients
come before recipes that compose them. The [recipe guide](./README.md)
provides suggested learning paths and explains the boundaries between similar examples.

Every row links an example with a runnable GitHub Actions or Effect CI workflow
(`.github/workflows/*.yml`, `.agents/ci.ts`, `.agents/ci/*.ts` or `src/workflow.ts`); the docs
build fails on a row without one. Planned work without an example has no row.

Rows marked for conventional GitHub Actions include comparison YAML alongside the
portable Effect CI version. ✅ means end-to-end execution in that actual environment;
local `cf dev` counts as Effect CI (local), not Effect CI on Cloudflare. 🔜 means unverified roadmap coverage,
not necessarily missing code; — means the execution model is irrelevant. Moving a
recipe into a group does not change its verification status.

`· containerless` is a capability label in the **Effect CI on Cloudflare** column,
not another execution environment. `✅ · containerless` means the entire recorded
recipe ran without a Container; `🔜 · containerless` is a planned containerless
path, not verified support. An unlabeled cell is not a claim that a container is
required. Source ingestion, checks/builds, and deployment must each be classified;
a DO-backed source ingredient alone does not make the downstream pipeline containerless.

### Author a workflow

Start with a conventional pipeline: install with npm or pnpm, pick a Node.js version and cache downloads. Then choose explicit actions or task discovery.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Test and build an npm project](./node-npm) | ✅ | ✅ | ✅ | ✅ |
| [Test and build a pnpm project](./node-pnpm) | ✅ | ✅ | ✅ | ✅ |
| [Run CI with your project’s Node.js version](./node-version) | ✅ | ✅ | ✅ | ✅ |
| [Reuse downloaded packages across runs](./package-manager-cache) | ✅ | ✅ | ✅ | ✅ |
| [Run package scripts without writing a workflow](./zero-config) | ✅ | ✅ | ✅ | ✅ |
| [Run one check from the terminal](./exported-actions) | ✅ | ✅ | ✅ | ✅ |
| [Check a React app locally before you push](./demo) | ✅ | ✅ | ✅ | — |

### Checkout and build artifacts

Change where inputs come from without changing actions; publish outputs separately.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Switch between local files and a Git commit](./source-providers) | — | ✅ | — | — |
| [Run CI on a specific GitLab commit](./gitlab-source) | — | ✅ | ✅ | ✅ |
| [Run CI on files from a private R2 bucket](./r2-source) | — | ✅ | ✅ | ✅ |
| [Build a Git commit stored in Cloudflare Artifacts](./artifacts-source) | — | ✅ | ✅ | ✅ |
| [Reuse a fixed set of files from a Durable Object](./durable-object-source) | — | ✅ | ✅ | ✅ |
| [Use one job’s build output in another job](./portable-artifacts) | ✅ | ✅ | ✅ | ✅ |

### Toolchains and container images

Select runtimes and OS tools before adding a custom image. A runner image is not a project image.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Run Node.js and Python versions set in Mise](./mise-toolchain) | ✅ | ✅ | ✅ | ✅ |
| [Add system tools to your CI image](./system-package) | ✅ | ✅ | ✅ | ✅ |
| [Run Python builds on Cloudflare](./cloudflare-toolchain) | ✅ | ✅ | ✅ | ✅ |
| [Preinstall tools for every CI run](./custom-runner-image) | — | ✅ | — | ✅ |
| [Build and run your app’s Docker image in CI](./docker-in-docker) | — | ✅ | — | 🔜 |
| [Give one workflow its own Dockerfile](./customize-container) | ✅ | ✅ | ✅ | 🔜 |

### Runners and execution tiers

Choose where the same program runs, from local containers to durable Workflows and isolates.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Run CI locally without installing its tools](./local-container) | ✅ | ✅ | ✅ | — |
| [Resume a Cloudflare build from a saved step](./cloudflare-runner) | ✅ | ✅ | ✅ | ✅ |
| [Switch between GitHub and self-hosted runners](./runner-selection) | ✅ | ✅ | ✅ | — |
| [Run your GitHub Actions jobs on Blacksmith](./blacksmith) | 🔜 | ✅ | 🔜 | — |
| [Format code in a Cloudflare Worker](./dynamic-worker-checks) | ✅ | ✅ | ✅ | ✅ · containerless |
| [Test an untrusted HTTP handler in isolation](./dynamic-project-checks) | — | ✅ | — | ✅ · containerless |

### Control flow and recovery

Add inspectable routing, parallel checks, retry policy, and compensation one at a time.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Choose which events run the whole deploy workflow](./ordered-deploy#condition-the-whole-group) | ✅ | ✅ | ✅ | ✅ |
| [Deploy only on pushes to main](./conditional-deploy) | ✅ | ✅ | ✅ | ✅ |
| [Skip a deploy when the built files are unchanged](./deploy-changed-output) | ✅ | ✅ | — | 🔜 |
| [Start CI from a deployment webhook](./deploy-hook) | ✅ | ✅ | ✅ | ✅ |
| [Report formatting issues without blocking CI](./optional-checks) | ✅ | ✅ | ✅ | ✅ |
| [Limit how long a build runs and how often it retries](./execution-policy) | ✅ | ✅ | ✅ | ✅ |
| [Retry a flaky test automatically](./retry) | — | ✅ | ✅ | ✅ |
| [Undo a deploy if a later check fails](./rollback-compensation) | ✅ | ✅ | ✅ | ✅ |
| [Test every combination of locale and currency](./matrix) | ✅ | ✅ | ✅ | ✅ |
| [Run one test suite across several jobs](./test-splitting) | ✅ | ✅ | ✅ | ✅ |
| [Balance parallel jobs using past test times](./timing-aware-splitting) | ✅ | ✅ | ✅ | ✅ |
| [Install once and run checks in parallel](./snapshot-fanout) | ✅ | ✅ | ✅ | ✅ |
| [Run parallel checks with dependencies preinstalled](./image-fanout) | — | — | — | ✅ |
| [Run each Turborepo task as a separate CI job](./turbo-distributed) | — | ✅ | ✅ | 🔜 |
| [Merge your own PR when it meets team rules](./small-change) | — | ✅ | 🔜 | 🔜 |

### Caching, reruns, and verification

Keep download caches, task caches, workspace checkpoints, and signed commit evidence distinct.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Reuse command results when files they read haven’t changed](./traced-cache) | — | ✅ | 🔜 | 🔜 |
| [Reuse Vite+ build output across runs](./vite-plus-cache) | ✅ | ✅ | ✅ | ✅ |
| [Reuse Turborepo task results across runs](./turborepo-cache) | ✅ | ✅ | ✅ | ✅ |
| [Choose which folders CI caches or turn caching off](./cache-policy) | ✅ | ✅ | ✅ | ✅ |
| [Skip checks that already passed for this commit](./verification-evidence) | ✅ | ✅ | ✅ | 🔜 |
| [Rerun a failed check and the jobs that depend on it](./dependency-aware-reruns) | ✅ | ✅ | ✅ | 🔜 |
| [Keep unaffected checks running after a push](./supersede-by-inputs) | — | ✅ | 🔜 | 🔜 |
| [Retry failed steps without losing the original run](./immutable-attempts) | ✅ | ✅ | ✅ | 🔜 |

### Secrets and outbound authentication

Keep credentials outside workspace containers, including authenticated outbound requests.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Keep secrets out of job logs and containers](./secure-secrets) | ✅ | ✅ | ✅ | ✅ |
| [Call a private API without giving the job a token](./secret-outbound) | — | ✅ | — | ✅ |
| [Deploy with Wrangler without storing a Cloudflare token](./oidc-wrangler) | ✅ | — | — | — |
| [Deploy with cf without storing a Cloudflare token](./oidc-cf) | ✅ | — | — | — |

### Hosted CI, notifications, and approvals

Integration recipes compose the earlier ingredients. Notification channels are not separate build pipelines.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Run GitHub checks on Cloudflare](./github-cloudflare-ci) ([deploy service](../apps/effect-ci)) | — | — | — | ✅ |
| [Release the exact code you checked locally](./release-flywheel) | — | ✅ | — | ✅ |
| [Approve a deploy in GitHub before it ships](./hitl-deploy) | ✅ | ✅ | ✅ | 🔜 |
| [Approve or reject a release in Slack](./cloudflare-hitl-release) | — | — | — | ✅ |

### Deployment and progressive release

Start with ordering and migrations, then add a recovery path.

| Recipe | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | :---: | :---: | :---: | :---: |
| [Test and deploy a Cloudflare Worker](./workers-deploy) | ✅ | ✅ | ✅ | 🔜 |
| [Build and serve a static site in a Worker](./containerless-site) | — | ✅ | — | — |
| [Deploy the backend before the frontend](./ordered-deploy) | ✅ | ✅ | ✅ | ✅ |
| [Update your D1 database before deploying a Worker](./d1-migration) | ✅ | ✅ | ✅ | 🔜 |
| [Undo a D1 migration if deployment fails](./d1-migration#rollback-is-not-filesystem-rewind) | 🔜 | ✅ | 🔜 | 🔜 |

## Evidence boundaries

- The demo has no `.agents/ci.ts` workflow, so the Effect CI host does not run
  it and its Cloudflare cell is not applicable here. Its remote runs are recorded
  in [actual runs](../apps/effect-ci/TRUSTED-REMOTE.md).
- Image fan-out's Cloudflare cell is the runs recorded in
  [its README](./image-fanout/README.md), driven by its own Worker. The Effect CI
  host does not run it, so Feature parity shows that cell as not run. Its
  `scripts/local.ts` replays the checks with Docker, not the Effect CI runner, so
  its local cell is not applicable.
- [Artifacts source example](./artifacts-source/README.md)
  includes a private repository-root fixture, revoked upload tokens and anonymous
  Git rejection. It is Artifacts upload/binding proof, not private GitHub remote import.
- Containerless recipes verify bounded formatting, project ESM and static-site
  paths separately. They do not imply full Vite+, native binaries or arbitrary
  lifecycle scripts can run in an isolate. Credentials stay in fixed-target brokers.
- [Flue repair](./flue-repair/README.md) and the demo's
  [HTTP error → verified unmerged PR](../apps/effect-ci/PUBLIC-REPAIR.md) are
  verifier scripts, not workflows, so they have no row. No repair is
  automatically merged or deployed.
- The [containerless site](./containerless-site) runs on its own Worker host
  (`cf workflows instances create`), which provides the `SiteHost` service; it ran
  there without a Container. An Effect CI host has no such service, so its Effect
  CI on Cloudflare cell reads —.
- [Workers Static Assets publishing](./static-assets-source) is a Cloudflare host
  proof with a host-held deploy credential, not a recipe, so it has no row. Its
  workflow sits in `src/ci.ts` so Effect CI hosts do not try to run it.
- Slack's reviewed release proof is not strict healthy automatic progression.
  Uncertain health needs a decision; rejection or timeout restores the prior allocation.
- Setup guides are not verified one-click installers. Use each app's documented
  Access, App and secret setup; do not deploy the whole repository blindly.
