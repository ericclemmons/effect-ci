import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

/** The steps of a local run that `key` may vouch for: they passed, and `CI.trusted` names its owner. */
export const signedSteps = (plan: CI.WorkflowPlan, key: string): ReadonlyArray<string> => plan.nodes.filter((node) => ["complete", "reused", "verified"].includes(node.status) &&
  Object.values(node.trusted ?? {}).includes(key) && CIInternal.untrustable(plan.nodes, node.id) === undefined).map(({ id }) => id)

/** The key Git signs commits with (`gpg.format ssh`), or EFFECT_CI_SIGNING_KEY. Only ssh-keygen ever reads it. */
const signingKey = (root: string): string | undefined =>
  process.env.EFFECT_CI_SIGNING_KEY ?? (git(root, ["config", "--get", "gpg.format"]) === "ssh" ? git(root, ["config", "--get", "user.signingkey"]) : undefined)

/** A file for `key`, which `ssh-keygen` takes: its own, or one with the public half when Git's setting is that half itself. ssh-agent has the other. */
const keyFile = (key: string, folder: string): string => {
  const literal = /^(?:key::)?(ssh-\S+ .+)$/.exec(key)?.[1], file = literal ? join(folder, "key.pub") : key.replace(/^~(?=\/)/, homedir())
  if (literal) writeFileSync(file, `${literal}\n`)
  return file
}
const publicKey = (file: string): string | undefined => {
  const pub = [file.endsWith(".pub") ? file : `${file}.pub`].find(existsSync)
  if (pub) return CIInternal.keyOf(readFileSync(pub, "utf8"))
  const read = spawnSync("ssh-keygen", ["-y", "-f", file], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] })
  return read.status === 0 ? CIInternal.keyOf(read.stdout) : undefined
}

/** Signs what passed, where `ci.ts` trusts this person's key for it, and sends that to the project's host. `before`: the files' tree as the
 * run started. Returns what to tell the person: nothing, when nothing here is theirs to sign. */
export const signPasses = async (root: string, plan: CI.WorkflowPlan, before: string | undefined): Promise<string | undefined> => {
  const host = projectHost(root), setting = signingKey(root)
  if (!host || !setting) return undefined
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-sign-"))
  try {
    const file = keyFile(setting, folder), key = publicKey(file), checks = key ? signedSteps(plan, key) : []
    if (!checks.length) return undefined
    const no = (why: string) => `Not signed: ${why}. The host runs ${checks.join(", ")} itself.`
    const tree = filesTree(root)
    if (!tree || tree !== before) return no("files changed while the checks ran")
    const repository = repositoryName(root), statement = CIInternal.statementOf({ version: 1, repository, tree, machine: `${process.platform}-${process.arch}`, checks })
    const made = spawnSync("ssh-keygen", ["-Y", "sign", "-n", CIInternal.signatureNamespace, "-f", file], { input: statement, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "ignore"] })
    if (made.status !== 0 || !made.stdout.startsWith("-----BEGIN SSH SIGNATURE-----")) return no("ssh-keygen couldn't sign with that key")
    const token = await hostToken(host).catch(() => undefined)
    const sent = await fetch(`${host}/git/${repository}.git/signed`, { method: "POST", signal: AbortSignal.timeout(15_000), body: JSON.stringify({ statement, signature: made.stdout }),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Basic ${Buffer.from(`effect-ci:${token}`).toString("base64")}` } : {}) } }).catch(() => undefined)
    return sent?.ok ? `Signed ${checks.join(", ")}: ${new URL(host).host} has it, for exactly these files.` : no(sent ? `${new URL(host).host} answered ${sent.status}` : `${new URL(host).host} didn't answer`)
  } finally { rmSync(folder, { recursive: true, force: true }) }
}
