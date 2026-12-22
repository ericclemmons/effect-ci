import * as CI from "@effect-ci/ci"
import * as Cloudflare from "@effect-ci/cloudflare"
import * as Config from "effect/Config"
import * as Redacted from "effect/Redacted"
import workflow from "../../../../examples/secure-secrets/.agents/ci.ts"
import { demoSecretResolver } from "./demo-secret-resolver.ts"

type Environment = Cloudflare.WorkflowEnvironment & { readonly CI_DEMO_SECRET?: string }
const missing = CI.step<Redacted.Redacted<string>>("require unknown secret", () => Config.Redacted("UNKNOWN"))
const missingWorkflow = CI.workflow("missing-secret", () => missing)

// The supplied value stays in trusted Worker memory. Neither variant starts a container.
export const SecureSecretsWorkflow = Cloudflare.workflowEntrypoint<Redacted.Redacted<string> | void, Environment>(
  parameters => Promise.resolve(parameters.event?.payload && typeof parameters.event.payload === "object" &&
    "scenario" in parameters.event.payload && parameters.event.payload.scenario === "missing" ? missingWorkflow : workflow),
  { secrets: environment => demoSecretResolver(environment.CI_DEMO_SECRET) },
)
