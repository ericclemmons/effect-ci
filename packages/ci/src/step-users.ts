// Step users: on a host, each step's commands run as that step's own uid.
//
// A check's CLI holds every secret the host granted the check (secret-grants.ts) in
// its environment, and a step's command holds the ones `CI.env` handed it. Linux lets
// a process read `/proc/<pid>/environ` of any process with its own uid, so commands
// sharing the CLI's uid could read all of them. On a host, the CLI therefore runs
// under a root launcher (`stepUsersLauncher`, installed by the host as root) that
// spawns each command for it as the uid of the command's step: a step's commands
// cannot read the CLI's environment, nor another step's commands'.
//
// The CLI runs as the image user (`node`). It asks the launcher for each command
// over a Unix socket in a directory only that user can open
// (`EFFECT_CI_STEP_SPAWNER`). Step uids share the image user's group, and files are
// group-writable (umask 002), so steps share the checkout and HOME as before.
// Step uids have no sudo; a step that asks for it (`CI.step(…, { sudo: true })`) runs as the
// image user, with its sudo, outside that isolation. A step without it that runs `sudo` fails
// with a hint to use `CI.image` or `{ sudo: true }`.
//
// Protocol: one connection per command. The CLI sends one JSON line,
// `{ step, command, cwd, env, sudo? }`; the launcher answers with JSON lines `{ o }`
// (stdout), `{ e }` (stderr), and last `{ exit, signal }` or `{ error }`.
// Closing the connection stops the command and its process group.
import { EventEmitter } from "node:events"
import { connect } from "node:net"

/** The socket the launcher serves; the CLI's commands never see it. */
export const stepSpawnerVariable = "EFFECT_CI_STEP_SPAWNER"

/** Where the host installs the launcher, as root, on every container start. */
export const stepUsersLauncherPath = "/usr/local/lib/effect-ci/step-users.mjs"

/** The first uid the launcher gives a step. The image user and system users are below it. */
export const firstStepUid = 20000

/** What the CLI's executor uses of a command's process: a ChildProcess, or a step user's. */
export interface CommandProcess {
  readonly stdout: { setEncoding(encoding: "utf8"): { on(event: "data", listener: (chunk: string) => void): unknown } } | null
  readonly stderr: { setEncoding(encoding: "utf8"): { on(event: "data", listener: (chunk: string) => void): unknown } } | null
  readonly exitCode: number | null
  readonly signalCode: string | null
  readonly pid?: number | undefined
  once(event: "error", listener: (error: Error) => void): unknown
  once(event: "close", listener: (code: number | null) => void): unknown
}

interface StepUserStream extends EventEmitter { setEncoding(encoding: "utf8"): StepUserStream }

export interface StepUserProcess extends EventEmitter {
  readonly stdout: StepUserStream
  readonly stderr: StepUserStream
  exitCode: number | null
  signalCode: string | null
  /** Stops the command and everything it started. */
  stop(): void
}

const stream = (): StepUserStream => {
  const emitter = new EventEmitter() as StepUserStream
  emitter.setEncoding = () => emitter
  return emitter
}

/** Runs `command` for `step` through the launcher at `socket`, as that step's uid. Emits
 * `close` (code) like a ChildProcess, or `error` when the launcher cannot run it. */
export const spawnAsStepUser = (socket: string, request: {
  readonly step: string; readonly command: string; readonly cwd: string; readonly env: NodeJS.ProcessEnv
  /** `CI.step(…, { sudo: true })`: as the image user, with its `sudo`, outside the isolation. */
  readonly sudo?: boolean
}): StepUserProcess => {
  const child = Object.assign(new EventEmitter(), {
    stdout: stream(), stderr: stream(), exitCode: null as number | null, signalCode: null as string | null,
    // The launcher stops the command's process group when the connection closes.
    stop: () => finish("close", null),
  })
  let buffer = "", done = false
  const finish = (event: "close" | "error", value: unknown) => {
    if (done) return
    done = true
    connection.destroy()
    child.emit(event, value)
  }
  const connection = connect(socket, () => connection.write(JSON.stringify(request) + "\n"))
  connection.setEncoding("utf8")
  connection.on("data", (chunk: string) => {
    buffer += chunk
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end)) as { o?: string; e?: string; exit?: number | null; signal?: string | null; error?: string }
      buffer = buffer.slice(end + 1)
      if (message.o !== undefined) child.stdout.emit("data", message.o)
      else if (message.e !== undefined) child.stderr.emit("data", message.e)
      else if (message.error !== undefined) finish("error", new Error(message.error))
      else if ("exit" in message) {
        child.exitCode = message.exit ?? null
        child.signalCode = message.signal ?? null
        finish("close", message.exit ?? null)
      }
    }
  })
  connection.on("error", error => finish("error", error))
  connection.on("close", () => finish("error", new Error("The step launcher closed before the command finished")))
  return child
}

/** The launcher, run as root: `env -0 | sudo -n node step-users.mjs <cli argv…>`. It reads
 * the CLI's environment from stdin (exactly, past sudo's environment policy), makes the
 * shared checkout and HOME group-writable, serves the socket, and runs the CLI as the
 * image user. Plain JavaScript, Node.js built-ins only. */
export const stepUsersLauncher = String.raw`// Effect CI step users launcher (@effect-ci/ci step-users.ts). Installed by the host, run as root.
import { spawn, execFileSync } from "node:child_process"
import { createServer } from "node:net"
import { appendFileSync, chmodSync, chownSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { constants } from "node:os"

const first = ${firstStepUid}
const user = process.env.EFFECT_CI_STEP_OWNER || "node"
const passwd = () => readFileSync("/etc/passwd", "utf8").split("\n")
const entry = passwd().find(line => line.startsWith(user + ":"))
if (!entry) { console.error("effect-ci: no user " + user + " for the check's CLI"); process.exit(1) }
const [, , ownerUid, ownerGid, , home] = entry.split(":")
const owner = { uid: Number(ownerUid), gid: Number(ownerGid), home }

const input = []
for await (const chunk of process.stdin) input.push(chunk)
const env = Object.fromEntries(Buffer.concat(input).toString("utf8").split("\0").filter(Boolean)
  .map(pair => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]))

process.umask(0o002)
// Steps share the checkout and HOME through the image user's group: what the
// image user wrote before this check (the checkout, the install) becomes group-writable.
try {
  execFileSync("find", ["/workspace", owner.home, "-xdev", "(", "-path", owner.home + "/.ssh", "-prune", ")", "-o",
    "(", "!", "-type", "l", "!", "-perm", "-g+w", "-exec", "chmod", "g+w", "{}", "+", ")"], { stdio: "ignore" })
} catch { /* a vanished or unreadable file keeps its mode */ }

const users = new Map()
const uidOf = step => {
  let uid = users.get(step)
  if (uid !== undefined) return uid
  uid = first + users.size
  users.set(step, uid)
  if (!passwd().some(line => line.split(":")[2] === String(uid)))
    appendFileSync("/etc/passwd", "effect-ci-step-" + (uid - first) + ":x:" + uid + ":" + owner.gid + ":Effect CI step:" + owner.home + ":/bin/sh\n")
  return uid
}

const groups = new Set()
const stop = pid => { try { process.kill(-pid, "SIGTERM") } catch {} }

const directory = mkdtempSync("/tmp/effect-ci-steps-")
chownSync(directory, owner.uid, owner.gid)
chmodSync(directory, 0o700)
const socket = directory + "/spawner"

const server = createServer(connection => {
  let buffer = "", child
  const send = message => { if (connection.writable) connection.write(JSON.stringify(message) + "\n") }
  connection.setEncoding("utf8")
  connection.on("error", () => {})
  connection.on("data", chunk => {
    if (child) return
    buffer += chunk
    const end = buffer.indexOf("\n")
    if (end < 0) return
    let request
    try { request = JSON.parse(buffer.slice(0, end)) } catch { send({ error: "Malformed step request" }); return connection.end() }
    const sudo = request.sudo === true
    child = spawn(String(request.command), { shell: true, cwd: request.cwd, env: request.env,
      uid: sudo ? owner.uid : uidOf(String(request.step)), gid: owner.gid, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    if (child.pid) groups.add(child.pid)
    let deniedSudo = false
    child.stdout.setEncoding("utf8").on("data", data => send({ o: data }))
    child.stderr.setEncoding("utf8").on("data", data => {
      if (!sudo && /^sudo: |is not in the sudoers file/m.test(data)) deniedSudo = true
      send({ e: data })
    })
    child.once("error", error => { send({ error: error.message }); connection.end() })
    child.once("close", (exit, signal) => {
      groups.delete(child.pid)
      if (deniedSudo && exit !== 0) send({ e: "\neffect-ci: step " + JSON.stringify(String(request.step)) + " has no sudo on this host:" +
        " its commands run as a user of their own, so they can't read another step's secrets. Install system packages" +
        " with CI.image(...), or give the step sudo with CI.step(..., { sudo: true }) (its commands then run outside that isolation).\n" })
      send({ exit, signal })
      connection.end()
    })
  })
  connection.on("close", () => { if (child?.pid && child.exitCode === null && child.signalCode === null) stop(child.pid) })
})

server.listen(socket, () => {
  chownSync(socket, owner.uid, owner.gid)
  chmodSync(socket, 0o600)
  const [file, ...args] = process.argv.slice(2)
  const cli = spawn(file, args, { uid: owner.uid, gid: owner.gid, stdio: ["ignore", "inherit", "inherit"],
    env: { ...env, HOME: owner.home, EFFECT_CI_STEP_SPAWNER: socket } })
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => cli.kill(signal))
  cli.once("error", error => { console.error("effect-ci: " + error.message); process.exit(127) })
  cli.once("exit", (code, signal) => {
    for (const pid of groups) stop(pid)
    server.close()
    rmSync(directory, { recursive: true, force: true })
    process.exit(code ?? 128 + (constants.signals[signal] ?? 0))
  })
})
`
