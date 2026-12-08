// CLI argument adapter only. Resource lifecycles live in the Alchemy stack.
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import type { HostSource } from "@effect-ci-testbed/app/host-source"

export const packagedSource = (from = fileURLToPath(import.meta.url)): HostSource | undefined => {
  for (let directory = dirname(from); directory !== dirname(directory); directory = dirname(directory)) {
    const path = join(directory, "package.json")
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    if (manifest.name === "effect-ci" && existsSync(join(directory, "host/index.js")))
      return { kind: "prebuilt", template: join(directory, "host"), cliVersion: manifest.version }
  }
}

export const runInfrastructure = async (args: readonly string[], options: { source: HostSource | undefined; format: "text" | "json" }) => {
  const { values } = parseArgs({ args: [...args], options: {
    name: { type: "string" }, email: { type: "string", multiple: true }, "instance-type": { type: "string" },
    "max-runs": { type: "string" }, image: { type: "string" }, "deploy-credentials": { type: "boolean" },
    "no-deploy-credentials": { type: "boolean" }, remove: { type: "boolean" }, plan: { type: "boolean" },
    adopt: { type: "boolean" }, format: { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help) {
    console.log(`effect-ci setup [--name <worker>] --email <address> [--plan] [--adopt]
Deploy the Worker, Workflows, container and Access resources with Alchemy.
Use pnpx effect-ci@latest setup when updating a host.

Authenticate Alchemy with an existing Cloudflare profile or CLOUDFLARE_API_TOKEN
and CLOUDFLARE_ACCOUNT_ID.
Set ALCHEMY_STATE_PASSPHRASE to encrypt secrets in Alchemy's local state.
Keep ALCHEMY_DIR (default ~/.config/effect-ci/alchemy) and the passphrase across deployments.

--instance-type <type>   Container size
--max-runs <n>           Concurrent runs
--image <reference>      Workspace image
--email <address>        Allowed operator (repeatable)
--deploy-credentials    Create an Alchemy-managed token issuer (requires token management authority)
--no-deploy-credentials  Do not declare a token issuer
--plan                  Show Alchemy's plan without deploying
--adopt                 Adopt existing host resources
--format=text|json      Output format

Alchemy owns the host resources. Artifacts repositories are retained.
The old setup --remove bulk deletion is no longer supported.`)
    return
  }
  if (values.remove) throw Error("setup --remove is no longer supported: Alchemy owns the host resources. See SELF-HOST.md for teardown.")
  if (values["deploy-credentials"] && values["no-deploy-credentials"]) throw Error("Choose one deploy-credentials option")
  if (values.format && !["text", "json"].includes(values.format)) throw Error("Expected --format=text or --format=json")
  if (!options.source) throw Error("No packaged host bundle; run deployment from apps/effect-ci or install effect-ci from npm")
  const settings = { EFFECT_CI_WORKER_NAME: values.name, EFFECT_CI_OPERATOR_EMAILS: values.email?.join(","),
    EFFECT_CI_INSTANCE_TYPE: values["instance-type"], EFFECT_CI_MAX_RUNS: values["max-runs"], EFFECT_CI_WORKSPACE_IMAGE: values.image,
    EFFECT_CI_DEPLOY_CREDENTIALS: values["deploy-credentials"] ? "true" : values["no-deploy-credentials"] ? "false" : undefined }
  for (const [key, value] of Object.entries(settings)) if (value !== undefined) process.env[key] = value
  const { deployHost } = await import("@effect-ci-testbed/app/infrastructure")
  const result = await deployHost(options.source, { plan: values.plan ?? false, adopt: values.adopt ?? false })
  if ((values.format ?? options.format) === "json") console.log(JSON.stringify({ ok: true, command: "setup", ...result }))
  else console.log(JSON.stringify(result, null, 2))
}
