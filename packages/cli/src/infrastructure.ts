// CLI argument adapter only. Resource lifecycles live in the host stack (apps/effect-ci/infrastructure.ts).
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import type { HostSource } from "@effect-ci/app/host-source"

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
    console.log(`effect-ci setup [--name <worker>] [--email <address>] [--plan] [--adopt]
Deploy or update your Effect CI host on Cloudflare: the Worker, Workflows,
container and Access application.

Prerequisite: cf auth login. Setup uses that login (or CLOUDFLARE_API_TOKEN).
Rerun pnpx effect-ci@latest setup to update the host.

--name <worker>          Host name (default effect-ci)
--email <address>        Who may sign in (repeatable; default: your cf login email)
--instance-type <type>   Container size
--max-runs <n>           Concurrent runs
--image <reference>      Workspace image
--deploy-credentials     Give runs on main deploy credentials (needs the
                         effect-ci-tokens cf profile: cf auth create effect-ci-tokens
                         --scopes user-api-tokens.write user:read account:read)
--no-deploy-credentials  Do not give runs deploy credentials
--plan                   Show the changes without deploying
--adopt                  Adopt existing host resources
--format=text|json       Output format

Deployment state is kept in ~/.config/effect-ci. Artifacts repositories are retained.`)
    return
  }
  if (values.remove) throw Error("setup --remove is no longer supported. See SELF-HOST.md for teardown.")
  if (values["deploy-credentials"] && values["no-deploy-credentials"]) throw Error("Choose one deploy-credentials option")
  if (values.format && !["text", "json"].includes(values.format)) throw Error("Expected --format=text or --format=json")
  if (!options.source) throw Error("No packaged host bundle; run deployment from apps/effect-ci or install effect-ci from npm")
  const settings = { EFFECT_CI_WORKER_NAME: values.name, EFFECT_CI_OPERATOR_EMAILS: values.email?.join(","),
    EFFECT_CI_INSTANCE_TYPE: values["instance-type"], EFFECT_CI_MAX_RUNS: values["max-runs"], EFFECT_CI_WORKSPACE_IMAGE: values.image,
    EFFECT_CI_DEPLOY_CREDENTIALS: values["deploy-credentials"] ? "true" : values["no-deploy-credentials"] ? "false" : undefined }
  for (const [key, value] of Object.entries(settings)) if (value !== undefined) process.env[key] = value
  const { deployHost } = await import("@effect-ci/app/infrastructure")
  const result = await deployHost(options.source, { plan: values.plan ?? false, adopt: values.adopt ?? false })
  if ((values.format ?? options.format) === "json") console.log(JSON.stringify({ ok: true, command: "setup", ...result }))
  else console.log(setupText(result as SetupResult))
}

type SetupResult =
  | { readonly plan: ReadonlyArray<{ readonly action: string; readonly resource: string }> }
  | { readonly host: string; readonly url: string; readonly credentialsFile: string }

/** What a person sees after `setup`: the plan's changes, or where the host is and what to run next. */
export const setupText = (result: SetupResult): string => {
  if ("plan" in result) {
    const changes = result.plan.filter(step => step.action !== "noop")
    const unchanged = result.plan.length - changes.length
    return [changes.length ? "Planned changes:" : "No changes.",
      ...changes.map(step => `  ${step.action} ${step.resource}`),
      ...(changes.length && unchanged ? [`  (${unchanged} unchanged)`] : [])].join("\n")
  }
  return [`Effect CI host ${result.host} is deployed at ${result.url}`,
    `Agent token: ${result.credentialsFile}`, "", "Next:",
    `  effect-ci login ${result.url}`,
    `  git push ${result.url}/git/<repo>.git main    # or: effect-ci push`].join("\n")
}
