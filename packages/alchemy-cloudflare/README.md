# Alchemy Cloudflare extensions

Reusable providers for public Cloudflare APIs exposed by Distilled but missing
from `@alchemy.run/cloudflare` 2.0.0-beta.88. The standalone host imports this
package; the CLI imports the app's infrastructure export.

[Provider collection](./src/index.ts#symbol=providers "source")

[Standalone host](../../apps/effect-ci/infrastructure.ts#symbol=hostStack "source")

## Resources

The provider collection also extends native Worker uploads with declarative
Workflow exports. Cloudflare needs these for `ctx.exports.WorkflowClass`;
ordinary environment bindings alone do not provide that API. The extension adds
those exports to multipart metadata after Distilled serialization, preserving
native bundling, Durable Object migrations and resource ownership. This narrow
adapter is pinned to the installed Alchemy/Distilled versions and is a candidate
for replacement by upstream support.

[Worker export adapter](./src/worker-provider.ts "source")

- **Workflow** extends Alchemy's Workflow resource with `concurrency.limit`.
  It owns the Workflow lifecycle through Distilled, including reading the current
  version's concurrency. Its host binding tracks Worker versions so configuration
  is reconciled after each upload. Name/jurisdiction changes require a new declaration;
  they never silently replace a Workflow and its instances. Existing Workflows
  require Alchemy adoption. Bind the hosting Worker before updating the Workflow.
- **withCredentials** runs one resource type's provider with its own Cloudflare
  credentials. The host creates its token issuer with the `effect-ci-tokens` cf
  profile, which may manage API tokens, while everything else uses the main login.
- **WorkerEventTriggers** owns one Worker's complete event-trigger set, including
  Artifacts push subscriptions and Workflow targets. Removing it clears that set.
  Declare targets as dependencies so they exist before registration.
- **WriteOnceWorkerSecret** initializes a missing Worker secret and preserves an
  existing write-only value. Changing its supplied value does not rotate a secret.
  Removing the declaration retains the secret; deleting the Worker removes it.
  Use native Worker secret bindings when normal value updates are desired.

[Workflow provider](./src/workflow.ts "source")

[Event-trigger provider](./src/worker-event-triggers.ts "source")

[Write-once secret provider](./src/write-once-worker-secret.ts "source")

`providers` includes native Cloudflare providers and registers the extended
Workflow provider under the native resource type. Do not separately declare a
native lifecycle resource for the same Workflow. Same-Worker Workflow bindings omit `scriptName`, and the custom resources
register those names after the Worker upload. Cross-Worker bindings retain their
explicit script name and are not added to local exports.

## Verification

`pnpm --filter @effect-ci-testbed/alchemy-cloudflare test` exercises the real
Distilled HTTP serializers against a local API fixture: fresh/adopted secrets,
Workflow creation and concurrency updates, event registration and removal.
This catches request/response contract mistakes without account credentials.

[Provider acceptance test](./src/providers.test.ts "source")

[Live host acceptance](../../apps/effect-ci/verification/alchemy/README.md)

These are local prototype extensions, not published packages or an upstream PR.
