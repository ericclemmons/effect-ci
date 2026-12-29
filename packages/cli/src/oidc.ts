import { workloadToken } from "./workload-auth.ts"
import { execFileSync, spawn } from "node:child_process"
import { parseArgs } from "node:util"
import { remoteOrigin } from "./remote-protocol.ts"
import { readProjectRemote } from "./remote-config.ts"

export const runOidc = async (args: string[], cwd: string, host?: string): Promise<void> => {
  const separator = args.indexOf("--")
  const command = separator < 0 ? [] : args.slice(separator + 1)
  const { values } = parseArgs({ args: separator < 0 ? args : args.slice(0, separator), options: {
    worker: { type: "string" }, scopes: { type: "string", default: "workers:edit" },
    help: { type: "boolean", short: "h" },
  } })
  if (values.help) {
    console.log(`ci oidc [--worker <name>] [--scopes <list>] -- <deploy command>     Deploy using temporary credentials`)
    return
  }
  if (!command.length) throw new Error("Provide a deploy command: ci oidc -- <deploy command>")
  const configured = (process.env.EFFECT_CI_REMOTE_URL || host) ?? readProjectRemote(
    execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim()).url
  if (!configured) throw new Error("Set EFFECT_CI_REMOTE_URL to your credential service")
  const issuer = remoteOrigin(configured)
  if (new URL(issuer).pathname !== "/") throw new Error("OIDC service must be an HTTPS origin without a path")
  if (new URL(issuer).protocol !== "https:") throw new Error("Workload credential exchange requires HTTPS")
  const identity = await workloadToken(issuer)
  const response = await fetch(`${issuer}/token`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${identity}`, "content-type": "application/json" },
    body: JSON.stringify({ worker: values.worker ?? "*", scopes: values.scopes!.split(/\s+/).filter(Boolean) }),
  })
  if (!response.ok) throw new Error(`OIDC exchange rejected (${response.status}); the service must allow this repository, branch, workflow and Worker`)
  const credential = await response.json() as { token: string; accountId: string; receipt: string }
  if (!credential.token || /[\r\n]/.test(credential.token) || !credential.receipt || /[\r\n]/.test(credential.receipt) || !/^[a-f0-9]{32}$/.test(credential.accountId)) {
    throw new Error("Invalid credential service response")
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const secret of [credential.token, credential.receipt]) console.log(`::add-mask::${secret.replaceAll("%", "%25")}`)
  }
  const revoke = async () => {
    const revoked = await fetch(`${issuer}/revoke`, { method: "POST", headers: { authorization: `Bearer ${credential.receipt}` }, redirect: "error", signal: AbortSignal.timeout(15_000) })
    if (!revoked.ok) throw new Error("Token revocation failed; the token will expire after 15 minutes")
  }
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, CLOUDFLARE_API_TOKEN: credential.token, CLOUDFLARE_ACCOUNT_ID: credential.accountId }
    delete env.EFFECT_CI_OIDC_TOKEN
    process.exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(command[0]!, command.slice(1), { cwd, env, stdio: "inherit" })
      child.on("error", reject)
      child.on("exit", (code) => resolve(code ?? 1))
    })
  } catch (error) {
    // The first error stays the one reported.
    await revoke().catch(() => console.error("Token revocation failed too; the token will expire after 15 minutes"))
    throw error
  }
  await revoke()
}
