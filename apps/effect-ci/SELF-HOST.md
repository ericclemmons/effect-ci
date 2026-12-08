# Self-host Effect CI

Deploy your own Effect CI host into your Cloudflare account with one command,
behind Cloudflare Access. Push any project to it from your machine (or from an
agent) and watch its CI stream back. No GitHub App, no secrets to manage.
Optionally, [deploy from `main`](#deploy-from-main-with-short-lived-credentials)
with a short-lived Cloudflare token for each run.

```sh
cf auth login
pnpx effect-ci@latest setup
```

That deploys the host from npm: no clone, no build, no Docker. It prints the
next commands:

```sh
pnpx effect-ci login https://effect-ci.<subdomain>.workers.dev
pnpx effect-ci push        # in your app
```

pnpm installs releases at least a day old. For the newest release, put the
flag before the package and ask for `@latest`: `pnpx --config.minimumReleaseAgeExclude=effect-ci effect-ci@latest setup`.
Without `@latest`, `pnpx` reuses the copy it cached up to a day ago, even with the flag, so rerunning setup to update a host can deploy an older release.

The host is one Worker with one container application. Each push runs your
project's checks in a fresh container: its [workflow](../../examples/demo/README.md)
if it has one, otherwise its `check`, `lint`, `test` and `build` scripts.

## Before you start

- A Cloudflare account on the Workers Paid plan (Containers).
- A [Zero Trust organization](https://one.dash.cloudflare.com) (the free plan is
  enough). The deploy script stops and says so if there is none.
- Node 24.11+, pnpm and Git. No Docker: runs use the Cloudflare-managed
  `cloudflare/debian-trixie` image, so setup builds and pushes no image.
- The [`cf` CLI](https://developers.cloudflare.com/cf/get-started/#install-cf):

  ```sh
  pnpm add -g cf@rc
  cf auth login
  ```

## Deploy the host

```sh
pnpx effect-ci@latest setup                         # Worker effect-ci
pnpx effect-ci@latest setup --name effect-ci-team   # or pick the name
```

The npm package carries the host's prebuilt Worker. [`setup`](../../packages/cli/src/setup.ts "source")
writes its configuration for your settings and runs these `cf` commands,
printing each one (to stderr). It is safe to rerun with the same name: it
updates what exists. A coding agent gets one JSON result on stdout
(`--format=json` asks for it explicitly); token values are never printed.

| Step | Command | Creates |
| --- | --- | --- |
| 1 | `cf deploy --prebuilt` | Worker `<worker>`, Workflows `<worker>` and `<worker>-push`, container application `<worker>-workspace` (no image to build), Artifacts namespace `<worker>` |
| 2 | `cf zero-trust access service-tokens create` | Service token `<worker>-agents` (first run only) |
| 3 | `cf zero-trust access applications create` | Access application `<worker>` covering every hostname of the Worker |
| 4 | `cf workers secrets update EFFECT_CI_ACCESS_AUD` | Pins the Worker to that Access application |

The Access application allows your `cf auth whoami` email (repeat `--email` to
allow others: `pnpx effect-ci@latest setup --email you@example.com --email teammate@example.com`)
and the service token. The Worker reads the authenticated identity from
[`ctx.access`](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#read-authenticated-user-identity-with-ctxaccess)
and refuses every request Access did not authenticate, so deleting the Access
application closes the host rather than opening it.

The service token's client ID and secret are written once to
`~/.config/effect-ci/<worker>.env` (mode 600). They are never printed.

Working on Effect CI itself? `pnpm run deploy` in `apps/effect-ci` of a clone
runs the same steps ([`deploy.ts`](./deploy.ts "source")), but builds the Worker
from source, so your changes and `EFFECT_CI_DOCKERFILE` apply.

### Settings

All optional. Flags win over the environment. `pnpx effect-ci@latest setup --help`
lists them.

| Flag | Variable | Default | Meaning |
| --- | --- | --- | --- |
| `--name` | `EFFECT_CI_WORKER_NAME` | `effect-ci` | Worker, Workflow, Access application and Artifacts namespace name |
| `--instance-type` | `EFFECT_CI_INSTANCE_TYPE` | `standard-2` | Container size per run: `lite`, `standard-1` … `standard-4`. See [instance size](#instance-size) |
| `--max-runs` | `EFFECT_CI_MAX_RUNS` | `2` | Runs (and so containers) at once. Further pushes queue. |
| `--email` | | your `cf` login | Who may sign in (repeat it) |
| `--image` | `EFFECT_CI_WORKSPACE_IMAGE` | | A digest-pinned image already in your account's registry (`registry.cloudflare.com/<account>/<repo>@sha256:…`) |
| `--deploy-credentials`, `--no-deploy-credentials` | | on when the `effect-ci-tokens` profile exists | See [deploy from main](#deploy-from-main-with-short-lived-credentials) |
| | `EFFECT_CI_PROJECT_ROOT` | `.` | Project directory inside each pushed repository |
| | `EFFECT_CI_DOCKERFILE` | | Your own workspace Dockerfile. Needs Docker and a clone (`pnpm run deploy`) |
| | `CLOUDFLARE_ACCOUNT_ID` | | Required when your login has several accounts |

### Instance size

Each run gets one container. The default, `standard-2` (1 vCPU, 6 GiB memory,
12 GB disk), is the smallest size that runs the walkthrough starter's lint and
build. On `standard-1` (½ vCPU, 4 GiB), `vp lint` with the starter's
`lint.jsPlugins` aborts (exit 134, `oxc_allocator … fixed_size.rs` panic).
Oxlint's JS-plugin memory pool does not fit in 4 GiB without swap. Without
`jsPlugins`, lint passes on `standard-1` too.

A container is billed per running second, mostly by memory size, so a
`standard-2` run costs about 1.5× a `standard-1` run of the same length. See
[Containers pricing](https://developers.cloudflare.com/containers/pricing/).
If your projects lint without JS plugins, `EFFECT_CI_INSTANCE_TYPE=standard-1`
is enough.

## Push a project

```sh
pnpx effect-ci login https://effect-ci.<subdomain>.workers.dev
cd ~/my-app
pnpx effect-ci push
```

If the project's `.cloudflare/ci/ci.ts` imports `effect-ci`, add it as a dev
dependency (`pnpm add -D effect-ci@latest`) before you push, so lint and
type-checking on the host can resolve it.
Once it is installed, a global or `pnpx` effect-ci runs that project's copy
(`effect-ci --version -v` says which; `--no-local` opts out). Setup always runs
the CLI you invoked, so keep running it as `pnpx effect-ci@latest setup`.

Open the host's URL in a browser (signed in through Access) for its version,
status and these next steps; `Accept: application/json` gets the same as JSON.

The first push uses your `cf` login to create the repository `my-app` in the
host's Artifacts namespace and adds a `cloudflare` Git remote. Each push asks
the host to start the run for that commit and streams it until it finishes.

A plain Git push starts the same kind of run without streaming it. Artifacts
starts the host's `effect-ci-push` Workflow for every push to the namespace; it
starts the commit's run unless one already exists. Runs are named
`artifacts-<repo>-<sha>`, so `effect-ci push` and its own push event never run a
commit twice. Plain Git needs a short-lived write token:

```sh
git -c http.extraHeader="Authorization: Bearer $(cf artifacts namespaces tokens create effect-ci --repo my-app --scope write --ttl 600 | jq -r .plaintext)" push cloudflare main
```

### Agents and CI

Use the service token instead of a browser login:

```sh
pnpx effect-ci --env-file ~/.config/effect-ci/<worker>.env push --format=json
```

The file holds `EFFECT_CI_REMOTE_URL`, `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`. Pushing still needs a `cf` login (or
`EFFECT_CI_ARTIFACTS_TOKEN`) for the Artifacts write token.

### Agents run checks, the host reuses them

The host can skip checks your agents already ran. Mark a check
`CI.check(…, { reuse: true })` and run a package.json script with
`workspace.exec("pnpm lint")`. Locally that runs through Vite+, which traces what
it reads. A command that isn't a script, such as `workspace.exec("vp lint")`, is
not traced and gets no receipt:

```ts
export const lint = CI.check("lint", function* () {
  const workspace = yield* install();
  return () => workspace.exec("pnpm lint"); // the package.json "lint" script
}, { reuse: true });
```

Then have each agent run it in its own clean worktree:

```sh
pnpx effect-ci --env-file ~/.config/effect-ci/<worker>.env run lint
# [lint] lint: receipt from effect-ci.<subdomain>.workers.dev for service-token:… (evidence fa2ea3990ac3)
```

1. When the project has its `cloudflare` remote and the host is signed in, a passing
   check sends what Vite+ traced it reading to the host. That's a SHA-256 for every
   file it read, its directory listings and env vars.
2. The host signs a receipt with `EFFECT_CI_RECEIPT_KEY`. Setup generates that
   key once, as a Worker secret. The receipt binds the repository, the check, the
   evidence digest, and the Access identity that sent it.
3. When main fast-forwards to that tree and you push, the run prints
   `◆ lint … verified by the receipt for …` instead of running lint. Any changed input
   makes the check run, and the run prints the first difference.

Directory listings are compared too. A checkout with ignored build output, such
as `.cloudflare/output` from an earlier `vp build`, lists entries the host's
fresh checkout does not, so its receipt never matches
(`.cloudflare entries changed`). Lint from a worktree that has not built.

Reads inside `node_modules` are not compared file by file. The lockfile's digest and
the package manager version (`packageManager` or `devEngines.packageManager`) stand
for them. This trusts a frozen-lockfile install of the same lockfile to produce
equivalent dependencies, so evidence from macOS matches the Linux workspace.
Agents need to rebase onto main, check, and fast-forward, as in a merge queue. A
merge commit whose tree no agent checked runs the check. Set `EFFECT_CI_RECEIPTS=0`
to stop submitting evidence.

A receipt is only as trustworthy as whoever is allowed to submit evidence. An
allowed agent that claims a pass for code that fails gets the check skipped. Two
guardrails limit this:

- **Who may submit.** The host issues receipts only to identities in
  `EFFECT_CI_RECEIPT_IDENTITIES`. Setup sets that to the `--email` operators
  and the agent service token (`service-token:<client id>`). To list others, set
  the variable when you deploy, as a comma-separated list. Anyone else Access
  admits gets a 403, and their checks run on the host. Anyone outside Access is
  always fully checked.
- **Which checks.** For checks that gate deploys or security, set
  `CI.check("test", …, { reuse: { agents: false } })`. Agents don't submit evidence
  for them, and the host never reuses an agent's pass, so they always run on the
  host.

## Deploy from main with short-lived credentials

Optional. With deploy credentials on, each run on `main` gets its own Cloudflare
token for `cf deploy`. The token lasts 30 minutes, can only write Workers in
this account, and is revoked when the run ends. Runs on other branches get no
token, and neither does a host without this setting. You never copy a token.

1. Once, authorize a `cf` profile that may manage API tokens. This opens the
   browser for consent:

   ```sh
   cf auth create effect-ci-tokens --scopes user-api-tokens.write user:read account:read
   ```

   Your everyday `cf auth login` stays as it is. Its scopes do not include
   API tokens, so setup uses this separate profile only for steps 7–8 below.
   Set `EFFECT_CI_TOKEN_PROFILE` to use another profile name.
2. Run setup again:

   ```sh
   pnpx effect-ci@latest setup
   ```

   Setup turns deploy credentials on whenever this profile exists. Without it,
   setup still deploys the host and prints the `cf auth create` command above;
   setup never opens a browser by itself. `--deploy-credentials` makes them
   required (setup stops before changing anything when the profile is missing
   or cannot manage tokens), and `--no-deploy-credentials` skips them. With the
   profile, after the usual steps, setup:

   | Step | Command | Creates |
   | --- | --- | --- |
   | 7 | `cf --profile effect-ci-tokens user tokens create` (or `roll`) | User API token `effect-ci <worker> issuer` with **API Tokens Write** |
   | 8 | `cf workers secrets update CLOUDFLARE_TOKEN_ISSUER` | The Worker secret runs mint from |

   Each rerun rolls the issuer, so a redeploy rotates it. Token values are
   never printed. The tokens belong to your Cloudflare user: if you leave the
   account, run setup again as another member.

   If Cloudflare refuses to create a token that can create tokens, the script
   falls back to one token, `effect-ci <worker> deploy`, with Workers Scripts
   Write on the account only. It stores that as `CLOUDFLARE_DEPLOY_TOKEN` and
   every main run receives it. It is long-lived but narrowly scoped, and each
   setup rolls it. The setup output says which mode it set up.
3. Gate the deploy in your `.cloudflare/ci/ci.ts`:

   ```ts
   const deploy = CI.action("deploy", function* () {
     const workspace = yield* build();
     return function* () {
       yield* CI.Secret("CLOUDFLARE_API_TOKEN"); // granted only on main
       return yield* workspace.exec("pnpm exec cf deploy", { cache: false });
     };
   });

   export default CI.workflow("app", function* () {
     yield* CI.parallel([lint(), build()]);
     return yield* CI.when(
       CI.Condition.all(CI.Condition.event("push"), CI.Condition.ref("refs/heads/main")),
       deploy(),
     );
   });
   ```

   Every pushed run sees the push as `CI.WorkflowEvent`: event `push` and
   `ref` `refs/heads/<branch>`. `effect-ci plan` lists `CLOUDFLARE_API_TOKEN`
   under the deploy step's secrets. On a host without deploy credentials, the
   step fails with `Missing required secret: CLOUDFLARE_API_TOKEN`.

How it works: on a run for a deploy ref, the Workflow uses the issuer to create
a user token named `effect-ci run <run id>`, just before the project's workflow
command starts. It passes the token to that command only, as `CLOUDFLARE_API_TOKEN`
and `CLOUDFLARE_ACCOUNT_ID`. Checkout and install never see it. After the run,
whether it passed or failed, the Workflow step `revoke deploy credentials`
deletes every token with that name. Output that contains the token value is
redacted.

| Variable (at setup) | Default | Meaning |
| --- | --- | --- |
| `EFFECT_CI_DEPLOY_REFS` | `refs/heads/main` | Space-separated refs whose runs get a token |
| `EFFECT_CI_TOKEN_PROFILE` | `effect-ci-tokens` | The `cf` profile that creates the issuer |

Every command in the run's workflow can read the token, including lint and
build. Only list a ref here if you trust its code to deploy. To turn deploy
credentials off, delete the Worker secret (`cf workers secrets delete CLOUDFLARE_TOKEN_ISSUER --worker <worker> --force`)
and the token `effect-ci <worker> issuer` (`cf --profile effect-ci-tokens user tokens list`, then `… delete <id> --force`).
Rerun setup with `--no-deploy-credentials` so it does not turn them back on.

## The workspace image

Runs use [`cloudflare/debian-trixie`](https://developers.cloudflare.com/containers/guides/image-management/#use-the-cloudflare-managed-image),
an image Cloudflare manages: Node.js 24.20.0 on Debian trixie slim. Nothing is
built or pushed, so setup needs no Docker.

The first command in each fresh container installs, as root, what the image
lacks: Git, curl and Python 3 (apt), pnpm, Vite+ and the `effect-ci` CLI at
the host's version (npm). Every project command then runs as `node` (uid
1000). This adds about 30 seconds to a cold start. Later runs of the same
project restore the workspace snapshot, which already holds the tools and the
Vite+ cache.

### Bring your own image

To preinstall tools (for faster cold starts) or add system packages, build your
own image. [`Dockerfile.workspace`](./Dockerfile.workspace "source") starts
`FROM` the same Node.js trixie image Cloudflare manages:

```dockerfile
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600

RUN apt-get update \
  && apt-get install --yes --no-install-recommends git curl ca-certificates python3 postgresql-client \
  && rm -rf /var/lib/apt/lists/*
```

Push it to your account's registry, then point setup at its digest:

```sh
pnpx effect-ci@latest setup --image registry.cloudflare.com/<account>/<repo>@sha256:<digest>
```

Or, from a clone, let `cf deploy` build it (Docker required) and push it:

```sh
EFFECT_CI_DOCKERFILE=./Dockerfile.workspace pnpm run deploy   # in apps/effect-ci
```
 Keep the default user `root`: the host provisions as root,
then runs project commands as `node`. The Dockerfile can live anywhere;
`EFFECT_CI_DOCKERFILE` is its path.

## What runs where

| Piece | Purpose |
| --- | --- |
| Worker [`standalone-worker.ts`](./src/standalone-worker.ts "source") | `/capabilities`, `/runs/:id[/events]`, `POST /artifacts/runs`, all behind Access |
| Workflow `<worker>` | One run per commit; `EFFECT_CI_MAX_RUNS` at once |
| Workflow `<worker>-push` | Started by Artifacts `cf.artifacts.repo.pushed` events for the namespace; starts the commit's run |
| Container `<worker>-workspace` | `cloudflare/debian-trixie`. Checks out the commit and runs the project as `node`, without host credentials |
| Artifacts namespace `<worker>` | Your pushed repositories. The host mints a 10-minute read token per checkout |

## Remove the host

```sh
pnpx effect-ci@latest setup --remove                 # or: --remove --name <worker>
```

It deletes, in this order, and lists each one as deleted or not found:

1. Workflows `<worker>` and `<worker>-push`, and the container application
   `<worker>-workspace`. Deleting a Worker does not delete these.
2. Worker `<worker>`.
3. Access application `<worker>` and service token `<worker>-agents`.
4. With the `effect-ci-tokens` profile: API tokens `effect-ci <worker> issuer`
   (or `effect-ci <worker> deploy`), and expired `effect-ci run …` tokens a
   crashed run left behind.
5. Every Artifacts repository in namespace `<worker>` (your pushed code; your
   local clones keep it), then the namespace.
6. `~/.config/effect-ci/<worker>.env`.

Workers your projects deployed are yours; delete them with `cf workers delete <name> --force`.
By hand, every `cf` delete needs `--force` when it runs without a terminal:

```sh
cf workflows delete <worker> --force
cf workflows delete <worker>-push --force
cf containers applications list --name <worker>-workspace           # note the id
cf containers applications delete <application-id> --force
cf workers delete <worker> --force
cf zero-trust access applications list --name <worker> --exact      # note the id
cf zero-trust access applications delete <app-id> --force
cf zero-trust access service-tokens list --name <worker>-agents     # note the id
cf zero-trust access service-tokens delete <token-id> --force
cf --profile effect-ci-tokens user tokens list                      # "effect-ci <worker> issuer", leftover "effect-ci run …"
cf --profile effect-ci-tokens user tokens delete <token-id> --force
cf artifacts namespaces repos list --namespace <worker>
cf artifacts namespaces repos delete <repo> --namespace <worker> --force
cf artifacts namespaces delete <worker> --force
rm ~/.config/effect-ci/<worker>.env
```

## The complete demo host

This repository's own host adds a GitHub App, Slack reviews, repair agents, a
GitHub Actions runner and OIDC deployment credentials. That setup is
[DEMO-HOST.md](./DEMO-HOST.md).
