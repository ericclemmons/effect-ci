import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import { hostToken } from "./git-credential.ts"
import { projectHost, repositoryName } from "./project-host.ts"

const git = (cwd: string, args: ReadonlyArray<string>, env = process.env): string | undefined => {
  try { return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined }
  catch { return undefined }
}

/** The Git tree a commit of all files here would have, without staging anything: in an index of its own. */
export const filesTree = (cwd: string): string | undefined => {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]), index = root && git(root, ["rev-parse", "--git-path", "index"])
  if (!root || !index) return undefined
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-tree-")), env = { ...process.env, GIT_INDEX_FILE: join(folder, "index") }
  try {
    if (existsSync(resolve(root, index))) copyFileSync(resolve(root, index), env.GIT_INDEX_FILE)
    execFileSync("git", ["add", "-A"], { cwd: root, env, stdio: "ignore" })
    return git(root, ["write-tree"], env)
  } catch { return undefined }
  finally { rmSync(folder, { recursive: true, force: true }) }
}

/** The steps of a local run whose pass is signed: asked for with `CI.signed`, and nothing a host decides for itself. */
export const signedSteps = (plan: CI.WorkflowPlan): ReadonlyArray<string> => plan.nodes.filter((node) => node.signed && ["complete", "reused", "verified"].includes(node.status) &&
  !node.always && !node.condition && !node.secrets.length && !node.approvals?.length).map(({ id }) => id)

/** The key Git signs commits with (`gpg.format ssh`), or EFFECT_CI_SIGNING_KEY. Only ssh-keygen ever reads it. */
const signingKey = (root: string): string | undefined =>
  process.env.EFFECT_CI_SIGNING_KEY ?? (git(root, ["config", "--get", "gpg.format"]) === "ssh" ? git(root, ["config", "--get", "user.signingkey"]) : undefined)

const sign = (key: string, statement: string): string | undefined => {
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-sign-"))
  try {
    // A public key by itself: ssh-agent has the other half.
    const literal = /^(?:key::)?(ssh-\S+ .+)$/.exec(key)?.[1], file = literal ? join(folder, "key.pub") : key.replace(/^~(?=\/)/, homedir())
    if (literal) writeFileSync(file, `${literal}\n`)
    const made = spawnSync("ssh-keygen", ["-Y", "sign", "-n", CIInternal.signatureNamespace, "-f", file], { input: statement, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "ignore"] })
    return made.status === 0 && made.stdout.startsWith("-----BEGIN SSH SIGNATURE-----") ? made.stdout : undefined
  } finally { rmSync(folder, { recursive: true, force: true }) }
}

/** Signs what passed and sends it to the project's host. `before`: the files' tree as the run started. Returns what to tell the person. */
export const signPasses = async (root: string, plan: CI.WorkflowPlan, before: string | undefined): Promise<string | undefined> => {
  const checks = signedSteps(plan)
  if (!checks.length) return undefined
  const no = (why: string) => `Not signed: ${why}. The host runs ${checks.join(", ")} itself.`
  const host = projectHost(root), key = signingKey(root), tree = filesTree(root)
  if (!host) return no("this project's Git remote isn't an effect-ci host")
  if (!key) return no("no SSH key. Set EFFECT_CI_SIGNING_KEY to its file, or let Git sign with it (gpg.format ssh)")
  if (!tree || tree !== before) return no("files changed while the checks ran")
  const repository = repositoryName(root), statement = CIInternal.statementOf({ version: 1, repository, tree, machine: `${process.platform}-${process.arch}`, checks })
  const signature = sign(key, statement)
  if (!signature) return no("ssh-keygen couldn't sign with that key")
  const token = await hostToken(host).catch(() => undefined)
  const sent = await fetch(`${host}/git/${repository}.git/signed`, { method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify({ statement, signature }),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Basic ${Buffer.from(`effect-ci:${token}`).toString("base64")}` } : {}) } }).catch(() => undefined)
  return sent?.ok ? `Signed ${checks.join(", ")}: ${new URL(host).host} has it, for exactly these files.` : no(sent ? `${new URL(host).host} answered ${sent.status}` : `${new URL(host).host} didn't answer`)
}
