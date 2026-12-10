# Deploy credentials: live verification (2026-12-06)

Host `effect-ci-selfhost-qa`, deployed from #500 (`EFFECT_CI_INSTANCE_TYPE` default
`standard-2`, managed `cloudflare/debian-trixie` image). The project is the walkthrough
starter (`examples/vite-react-cloudflare`), renamed to Worker `effect-ci-qa-walkthrough`.
Its `.cloudflare/ci/ci.ts` runs lint and build in parallel, then `cf deploy` only for
pushes to `main`:

```ts
const deploy = CI.action("deploy", function* () {
  const workspace = yield* build();
  const pm = yield* CI.PackageManager.JavaScript(workspace);
  return function* () {
    yield* CI.secret("CLOUDFLARE_API_TOKEN");
    return yield* pm.exec("cf deploy");
  };
});

export default CI.workflow("walkthrough", function* () {
  yield* CI.parallel([lint(), build()]);
  return yield* CI.when(
    CI.Condition.all(CI.Condition.event("push"), CI.Condition.ref("refs/heads/main")),
    deploy(),
  );
});
```

The CLI was packed from this branch's `packages/effect-ci`. Token values never
appeared in any output. Token listings below show names only.

## 1. One-time authorization (owner)

```sh
cf auth create effect-ci-tokens --scopes user-api-tokens.write user:read account:read
```

Without the profile, `pnpm run deploy --deploy-credentials` stops before changing
anything and prints that command. The cf OAuth client rejects
`account-api-tokens.write` (`Invalid cf OAuth scope(s)`) but accepts
`user-api-tokens.write`, so all tokens here are user-owned.

## 2. Deploy with credentials: the issuer path

```console
$ EFFECT_CI_WORKER_NAME=effect-ci-selfhost-qa pnpm run deploy --deploy-credentials
…
$ cf --profile effect-ci-tokens user tokens list
$ cf --profile effect-ci-tokens user tokens create --name 'effect-ci effect-ci-selfhost-qa issuer'
$ cf workers secrets update CLOUDFLARE_TOKEN_ISSUER --worker effect-ci-selfhost-qa --type secret_text --text <CLOUDFLARE_TOKEN_ISSUER>
…
Deploys: runs on refs/heads/main get their own 30-minute Workers Scripts Write token as CLOUDFLARE_API_TOKEN, revoked when the run ends.
```

Cloudflare allowed the OAuth profile to create a token with **API Tokens Write**,
so the fallback (one long-lived deploy token) was not used. Worker bindings:
`EFFECT_CI_DEPLOY_REFS=refs/heads/main`, `EFFECT_CI_DEPLOY_ACCOUNT_ID=<account>`.
Secrets: `CLOUDFLARE_TOKEN_ISSUER`, `EFFECT_CI_ACCESS_AUD`, `EFFECT_CI_RECEIPT_IDENTITIES`,
`EFFECT_CI_RECEIPT_KEY`. Tokens before any run: `effect-ci effect-ci-selfhost-qa issuer` only.

## 3. Feature branch: no token, no deploy

```console
$ git switch feat/deploy-credentials && git commit -am "feat: Tag the API response for live QA"
$ effect-ci --env-file ~/.config/effect-ci/effect-ci-selfhost-qa.env push
Remote Workflow artifacts-app-1f0d47a3301174f68ab6752cb9a9405c15ff5915
✓ checkout
✓ install depends on checkout
✓ build depends on install
✓ lint depends on install
– deploy depends on build, lint
  if: event in [push] and ref in [refs/heads/main]
✓ Workflow completed
```

Token names, sampled every 5 seconds from 05:50:33 to 05:52:03 UTC (17 samples):
always `['effect-ci effect-ci-selfhost-qa issuer']`. The run minted no token.

## 4. Main: real `cf deploy` with a per-run token, then revocation

```console
$ git switch main && git merge --no-ff feat/deploy-credentials
$ effect-ci --env-file ~/.config/effect-ci/effect-ci-selfhost-qa.env push
Remote Workflow artifacts-app-006a370a7f697a9c5b2d495207d1ed64f95b2f78
✓ checkout
✓ install depends on checkout
✓ build depends on install
✓ lint depends on install
✓ deploy depends on build, lint
│  ✨ Success! Uploaded 8 files (0.78 sec)
│  Uploaded effect-ci-qa-walkthrough (2.76 sec)
│  Deployed effect-ci-qa-walkthrough triggers (0.48 sec)
│    https://effect-ci-qa-walkthrough.ericclemmons.workers.dev
✓ Workflow completed

$ curl -s https://effect-ci-qa-walkthrough.ericclemmons.workers.dev/api/name
{"name":"Cloudflare","deployedFrom":"effect-ci self-host","run":"live-qa"}
```

Token names over the run (UTC):

```text
05:50:33  ['effect-ci effect-ci-selfhost-qa issuer']
05:52:58  ['effect-ci effect-ci-selfhost-qa issuer', 'effect-ci run artifacts-app-006a370a7f697a9c5b2d495207d1ed64f95b2f78']
05:53:20  ['effect-ci effect-ci-selfhost-qa issuer']
```

The Workflow instance's last step, `revoke deploy credentials`, succeeded with
output `1` (one token deleted). The run token existed for about 22 seconds.

## 5. Instance size (lint crash)

Probe in the same container, running the starter's `vp lint` with `lint.jsPlugins`
(vite-plus/oxlint-plugin):

| Instance | Memory | Lint with `jsPlugins` | Lint without |
| --- | --- | --- | --- |
| `standard-1` | 4 GiB, no swap, overcommit 0 | exit 134, `oxc_allocator/src/pool/fixed_size.rs:112` panic (also with `--threads 1`) | pass, 1.2s |
| `standard-2` | 6 GiB | pass, 764ms | pass, 610ms |

The self-host default is now `standard-2`.
