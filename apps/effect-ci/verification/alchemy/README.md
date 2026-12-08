# Native Alchemy deployment acceptance — 2026-12-08

The existing standalone host, `https://effect-ci.ericclemmons.workers.dev`, now
uses Alchemy for its complete deployment. The runtime Worker source is unchanged.
The bespoke `setup.ts`, deployment shell commands and packaged cf Build Output
are gone. The CLI imports the app's package export; the app imports reusable
providers from `packages/alchemy-cloudflare`.

[Host infrastructure](../../infrastructure.ts#symbol=hostStack "source")

[Repository stack](../../alchemy.run.ts "source")

[Reusable providers](../../../../packages/alchemy-cloudflare/README.md)

## Confirmed upstream gaps

Inspected and exercised `alchemy` / `@alchemy.run/cloudflare` `2.0.0-beta.88`
and `@distilled.cloud/cloudflare` `1.0.0-rc.23`:

- **Workflow concurrency:** Distilled's `putWorkflow` accepts `concurrency.limit`;
  native Alchemy does not expose it. The extended Workflow provider owns reads,
  adoption, updates and deletion. It reads concurrency from the latest version.
- **Worker event subscriptions:** Distilled exposes `getScriptEventTriggers` and
  `putScriptEventTriggers` at `/accounts/{accountId}/triggers/{scriptName}`.
  The resource owns the complete trigger set. This is not a Queue subscription.
- **Declarative Workflow exports:** this host accesses Workflows through
  `ctx.exports`. Native Alchemy uploads environment bindings but omits Workflow
  declarations from upload metadata's `exports` map. Distilled also lacks the
  full Workflow-export field types. A small adapter around the native Worker
  provider adds those wire declarations after serialization. Native Alchemy still
  owns bundling, adoption, Durable Object migrations and deletion.

Native Alchemy supplies Workers, DO-managed containers, Artifacts bindings,
Access, service tokens, API tokens and Ed25519 keys. A write-once secret resource
initializes fresh hosts while preserving an adopted, unreadable signing key.
Access discovery preserves the existing application ID and audience.

## Live evidence

- Packaged deployment and redeployment succeeded against the existing host.
- Direct repository deployment through `alchemy deploy --yes --adopt` also
  succeeded, building the unchanged Worker from source.
- Worker reconciliation reported no deleted, renamed, transferred or new Durable
  Object classes. Both existing namespaces remained bound.
- Worker version metadata contains both Workflow exports, both Durable Object
  exports and the `GitCheckoutOutbound` Worker entrypoint.
- Live run Workflow concurrency: `limit: 2`.
- Live event subscription: `cf.artifacts.repo.pushed`, namespace `effect-ci`,
  target Workflow `effect-ci-push` on the same Worker.
- Unauthenticated `/capabilities`: HTTP 302 to Access. Existing service-token
  credentials: HTTP 200, protocol `effect-ci-remote-v1`, event mode `workflow`.
- Plain Git push of revision `1f02402ed153865f9242acfb4e08c7724bad67e5`
  triggered dispatcher `94571958-7d17-4e8c-86a8-567a79a6ea0e` with trigger source
  `event`. It completed and started
  `artifacts-effect-ci-alchemy-acceptance-flk2f3f9-1f02402ed153865f9242acfb4e08c7724bad67e5`.
  That run completed checkout, installation and the npm project's test/site-build
  workflow. No `POST /artifacts/runs` was used to start it.

Earlier plain-push probes exposed the missing Workflow-export declaration:
subscriptions fired, but the dispatcher could not find its local Workflow.
The successful run above uses the corrected metadata adapter. The provider
fixture also caught and fixed an extra GET parameter that Distilled serialized
as an invalid request body.

## Fresh-host acceptance

A new host `effect-ci-fresh-368dc8` was provisioned in the existing account from
an empty encrypted state directory, with no `--adopt` and no pre-existing Worker,
Access application, service token, signing key, container or Artifacts repository.
The user confirmed that a new host in this account is the intended test scope.

- Initial deployment and repeat deployment succeeded.
- Unauthenticated capabilities returned 302; the newly issued service token got 200.
- The new signing key was available at `/receipts`; its public key remained
  identical after redeployment.
- A new npm project was pushed with plain Git to the new Artifacts namespace.
  Run `artifacts-acceptance-b8f82a2e532c5b2196f81f13108920f24e8ab230`
  completed checkout, install, test and site build with `success: true`.
- The actual stack is also compiled offline in the deployment test: no cloud
  calls, no demo service bindings, and the configured Workflows and push events.

[Offline stack fixture](../../src/self-host-stack.fixture.ts "source")

## Local verification

- `pnpm check`: passed across packages, apps and examples, including eight
  published-layout package tests.
- CLI test suite: 70 passed.
- Provider tests: real Distilled serializers against a local API fixture, covering
  fresh/adopted secrets, Workflow create/update/read/delete, ownership rejection,
  concurrency validation, Worker-version reconciliation and event registration /
  removal. A multipart fixture checks Workflow exports preserve DO declarations,
  external bindings and the Worker module.
- App and provider package typechecks passed.
- Nine host-profile tests pass, including packing the actual app dependency
  without private configuration or generated runtimes. The Linux standalone
  CLI dependency closure also packages successfully.

## State and limits

Stack `EffectCI`, stage `effect-ci`, uses local encrypted state at
`~/.config/effect-ci/alchemy`. The migration passphrase is in the private file
`~/.config/effect-ci/alchemy-state-passphrase` (mode 600). Keep both, and supply
the passphrase as `ALCHEMY_STATE_PASSPHRASE` on subsequent deployments.
Existing agent credentials and the signing-key binding were retained. Migration
used the existing cf OAuth session in memory without requesting broader scopes;
normal deployment uses Alchemy authentication or environment credentials.

New-host provisioning in the existing account is verified above. A separate
account without Workers/Zero Trust prerequisites, native issuer creation, explicit token rotation,
custom container images were not live-tested. Native destruction removed the
Worker, Workflows and Access resources, but container snapshot cleanup returned
HTTP 403 with the existing OAuth session. The generated container application
was then deleted directly; snapshot cleanup remains incomplete. The encrypted
fixture state is retained for diagnosis. No broader credentials were requested.
The generated Artifacts repository and namespace were also deleted.
Artifacts repository data is retained. The secret initializer retains its binding
when removed by itself. The Worker metadata adapter is version-specific and
should be replaced when upstream exposes declarative Workflow exports. Upstream concurrency support is already proposed in
[Alchemy #4127](https://github.com/alchemy-run/alchemy/pull/4127); no duplicate was opened.
