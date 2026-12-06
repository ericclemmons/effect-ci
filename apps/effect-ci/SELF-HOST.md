# Self-host Effect CI

Deploy your own Effect CI host into your Cloudflare account with one command,
behind Cloudflare Access. Push any project to it from your machine (or from an
agent) and watch its CI stream back. No GitHub App, no secrets to manage.

```sh
cf auth login
pnpm run deploy            # in apps/effect-ci
effect-ci login https://effect-ci.<subdomain>.workers.dev
effect-ci push             # in your app
```

The host is one Worker with one container application. Each push runs your
project's checks in a fresh container: its [workflow](../../examples/demo/README.md)
if it has one, otherwise its `check`, `lint`, `test` and `build` scripts.

## Before you start

- A Cloudflare account on the Workers Paid plan (Containers).
- A [Zero Trust organization](https://one.dash.cloudflare.com) (the free plan is
  enough). The deploy script stops and says so if there is none.
- Node 24.11+, pnpm, Git and a running [Docker](https://docs.docker.com/get-started/get-docker/).
  `cf deploy` builds the workspace image locally and pushes it to your account's
  container registry.
- The [`cf` CLI](https://developers.cloudflare.com/cf/get-started/#install-cf):

  ```sh
  npm install --global cf@rc
  cf auth login
  ```

## Deploy the host

```sh
git clone https://github.com/ericclemmons/effect-ci-testbed.git
cd effect-ci-testbed
pnpm install --frozen-lockfile
cd apps/effect-ci
pnpm run deploy
```

[`deploy.ts`](./deploy.ts "source") runs these `cf` commands and prints each one.
It is safe to rerun: it updates what exists.

| Step | Command | Creates |
| --- | --- | --- |
| 1 | `cf deploy` | Worker `effect-ci`, Workflows `effect-ci` and `effect-ci-push`, container application `effect-ci-workspace`, Artifacts namespace `effect-ci` |
| 2 | `cf zero-trust access service-tokens create` | Service token `effect-ci-agents` (first run only) |
| 3 | `cf zero-trust access applications create` | Access application `effect-ci` covering every hostname of the Worker |
| 4 | `cf workers secrets update EFFECT_CI_ACCESS_AUD` | Pins the Worker to that Access application |

The Access application allows your `cf auth whoami` email (repeat `--email` to
allow others: `pnpm run deploy --email you@example.com --email teammate@example.com`)
and the service token. The Worker reads the authenticated identity from
[`ctx.access`](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#read-authenticated-user-identity-with-ctxaccess)
and refuses every request Access did not authenticate, so deleting the Access
application closes the host rather than opening it.

The service token's client ID and secret are written once to
`~/.config/effect-ci/effect-ci.env` (mode 600). They are never printed.

### Settings

Set these before `pnpm run deploy`. All are optional.

| Variable | Default | Meaning |
| --- | --- | --- |
| `EFFECT_CI_WORKER_NAME` | `effect-ci` | Worker, Workflow, Access application and Artifacts namespace name |
| `EFFECT_CI_INSTANCE_TYPE` | `standard-1` | Container size per run: `lite`, `standard-1` … `standard-4` |
| `EFFECT_CI_MAX_RUNS` | `2` | Runs (and so containers) at once. Further pushes queue. |
| `EFFECT_CI_PROJECT_ROOT` | `.` | Project directory inside each pushed repository |
| `EFFECT_CI_DOCKERFILE` | `./Dockerfile.workspace` | The workspace image to build |
| `EFFECT_CI_WORKSPACE_IMAGE` | | A prebuilt image reference instead of a build: no Docker needed |
| `CLOUDFLARE_ACCOUNT_ID` | | Required when your login has several accounts |

## Push a project

> The npm-installed `effect-ci` CLI and `effect-ci login` ship separately. Until
> then, use this repository's CLI: `export PATH="$PWD/node_modules/.bin:$PATH"`
> from the repository root, and put `EFFECT_CI_REMOTE_URL=<host>` in your app's
> `.env.local` with `cloudflared access login <host>` instead of `effect-ci login`.

```sh
npm install --global effect-ci
effect-ci login https://effect-ci.<subdomain>.workers.dev
cd ~/my-app
effect-ci push
```

The first push uses your `cf` login to create the repository `my-app` in the
host's Artifacts namespace and adds a `cloudflare` Git remote. Each push asks
the host to start the run for that commit and streams it until it finishes.

A plain Git push starts the same kind of run without streaming it. Artifacts
starts the host's `effect-ci-push` Workflow for every push to the namespace; it
starts the commit's run unless one already exists. Runs are named
`artifacts-<repo>-<sha>`, so `effect-ci push` and its own push event never run a
commit twice. Plain Git needs a short-lived write token:

```sh
git -c http.extraHeader="Authorization: Bearer $(cf artifacts namespaces tokens create effect-ci --repo my-app --scope write --ttl 600 | jq -r .plaintext)" push cloudflare
```

### Agents and CI

Use the service token instead of a browser login:

```sh
effect-ci --env-file ~/.config/effect-ci/effect-ci.env push --format=json
```

The file holds `EFFECT_CI_REMOTE_URL`, `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`. Pushing still needs a `cf` login (or
`EFFECT_CI_ARTIFACTS_TOKEN`) for the Artifacts write token.

## Customize the workspace image

Runs execute in [`Dockerfile.workspace`](./Dockerfile.workspace "source"). It
extends a base image with Node.js, pnpm, Git, mise, Vite+ and the Effect CI
runtime, the same way Cloudflare Sandbox images extend `cloudflare/sandbox`:

```dockerfile
FROM effect-ci-workspace-base:local

USER root
RUN apt-get update \
  && apt-get install --yes --no-install-recommends postgresql-client \
  && rm -rf /var/lib/apt/lists/*
USER node
```

`cf deploy` builds the base ([`Dockerfile.standalone`](./Dockerfile.standalone "source"))
locally as `effect-ci-workspace-base:local`, then builds your file `FROM` it and
pushes the result to your account's registry. Keep the final user `node`: the host
runs project commands only as uid 1000. To keep your Dockerfile outside this
repository, set `EFFECT_CI_DOCKERFILE` to its path.

## What runs where

| Piece | Purpose |
| --- | --- |
| Worker [`standalone-worker.ts`](./src/standalone-worker.ts "source") | `/capabilities`, `/runs/:id[/events]`, `POST /artifacts/runs`, all behind Access |
| Workflow `effect-ci` | One run per commit; `EFFECT_CI_MAX_RUNS` at once |
| Workflow `effect-ci-push` | Started by Artifacts `cf.artifacts.repo.pushed` events for the namespace; starts the commit's run |
| Container `effect-ci-workspace` | Checks out the commit and runs the project, unprivileged, without host credentials |
| Artifacts namespace `effect-ci` | Your pushed repositories. The host mints a 10-minute read token per checkout |

## Remove the host

```sh
cf zero-trust access applications list --name effect-ci --exact   # note the id
cf zero-trust access applications delete <app-id>
cf zero-trust access service-tokens list --name effect-ci-agents   # note the id
cf zero-trust access service-tokens delete <token-id>
cf workers delete effect-ci
```

Deleting the Worker also removes its Workflows and container application.
Artifacts repositories stay until you delete them with `cf artifacts namespaces repos delete`.

## The complete demo host

This repository's own host adds a GitHub App, Slack reviews, repair agents, a
GitHub Actions runner and OIDC deployment credentials. That setup is
[DEMO-HOST.md](./DEMO-HOST.md).
