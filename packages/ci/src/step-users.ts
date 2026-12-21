// Step users: on a host, each step's commands run as that step's own uid.
//
// A check's CLI holds every secret the host granted the check (secret-grants.ts) in
// its environment, and a step's command holds the ones `CI.env` handed it. Linux lets
// a process read `/proc/<pid>/environ` of any process with its own uid, so commands
// sharing the CLI's uid could read all of them. On a host, a root daemon
// (`stepUsersDaemon`, started by the host as root on every container start) runs each
// command for the CLI as the uid of the command's step: a step's commands cannot read
// the CLI's environment, nor another step's commands'.
//
// Host containers run with no_new_privs: nothing in them gains root (no sudo, no
// setuid). The daemon is root from the start (the host's start command), and only
// drops to step uids, which no_new_privs allows.
//
// The CLI runs as the image user (`node`) and asks the daemon for each command over a
// Unix socket in a directory only that user can open (`EFFECT_CI_STEP_SPAWNER`). Step
// uids share the image user's group, and files are group-writable (umask 002), so steps
// share the checkout and HOME as before. A step whose `sudo` fails (there is none) is told
// to install system packages with `CI.image`.
//
// Protocol: one connection per command. The CLI sends one JSON line,
// `{ step, command, cwd, env }`; the daemon answers with JSON lines `{ o }`
// (stdout), `{ e }` (stderr), and last `{ exit, signal }` or `{ error }`. Closing the
// connection stops the command and its process group. Before and after each command,
// every file in the checkout and HOME gives its group its owner's access.
import { EventEmitter } from "node:events"
import { connect } from "node:net"

/** The socket the daemon serves, set by the host on a check's CLI; its commands never see it. */
export const stepSpawnerVariable = "EFFECT_CI_STEP_SPAWNER"

/** Where the host installs the daemon, as root, on every container start. */
export const stepUsersDaemonPath = "/usr/local/lib/effect-ci/step-users.mjs"

/** The socket, in a directory only the image user can open. */
export const stepUsersSocket = "/run/effect-ci-steps/spawner"

/** The first uid the daemon gives a step. The image user and system users are below it. */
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

/** Runs `command` for `step` through the daemon at `socket`, as that step's uid. Emits
 * `close` (code) like a ChildProcess, or `error` when the daemon cannot run it. */
export const spawnAsStepUser = (socket: string, request: {
  readonly step: string; readonly command: string; readonly cwd: string; readonly env: NodeJS.ProcessEnv
}): StepUserProcess => {
  const child = Object.assign(new EventEmitter(), {
    stdout: stream(), stderr: stream(), exitCode: null as number | null, signalCode: null as string | null,
    // The daemon stops the command's process group when the connection closes.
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
  connection.on("error", error => finish("error", new Error(`The host's step users daemon is unavailable (${error.message})`)))
  connection.on("close", () => finish("error", new Error("The host's step users daemon closed before the command finished")))
  return child
}

/** The daemon, run as root: `node step-users.mjs`. It serves the socket until the container
 * stops. Plain JavaScript, Node.js built-ins only. */
export const stepUsersDaemon = String.raw`// Effect CI step users daemon (@effect-ci/ci step-users.ts). Installed and started by the host, as root.
import { spawn, execFileSync } from "node:child_process"
import { createServer } from "node:net"
import { appendFileSync, chmodSync, chownSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { dirname } from "node:path"

const first = ${firstStepUid}
const socket = process.argv[2] || "${stepUsersSocket}"
const user = process.env.EFFECT_CI_STEP_OWNER || "node"
const passwd = () => readFileSync("/etc/passwd", "utf8").split("\n")
const entry = passwd().find(line => line.startsWith(user + ":"))
if (!entry) { console.error("effect-ci: no user " + user + " for the check's CLI"); process.exit(1) }
const [, , ownerUid, ownerGid, , home] = entry.split(":")
const owner = { uid: Number(ownerUid), gid: Number(ownerGid), home }

process.umask(0o002)

// Steps share the checkout and HOME through the image user's group, as if each were the image
// user: a file's group gets its owner's access (g=u), for what the image user wrote before a
// command and for what each command wrote, whatever modes it chose (a 0700 cache, a 0600 file).
// Only files whose group lacks an owner bit are changed. ~/.ssh stays the image user's.
const share = () => {
  try {
    execFileSync("find", ["/workspace", owner.home, "-xdev", "(", "-path", owner.home + "/.ssh", "-prune", ")", "-o",
      "(", "!", "-type", "l", "(", "-perm", "-u=r", "!", "-perm", "-g=r", "-o", "-perm", "-u=w", "!", "-perm", "-g=w",
      "-o", "-perm", "-u=x", "!", "-perm", "-g=x", ")", "-exec", "chmod", "g=u", "{}", "+", ")"], { stdio: "ignore" })
  } catch { /* a vanished or unreadable file keeps its mode */ }
}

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

const stop = pid => { try { process.kill(-pid, "SIGTERM") } catch {} }

mkdirSync(dirname(socket), { recursive: true })
chownSync(dirname(socket), owner.uid, owner.gid)
chmodSync(dirname(socket), 0o700)
rmSync(socket, { force: true })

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
    share()
    child = spawn(String(request.command), { shell: true, cwd: request.cwd, env: request.env,
      uid: uidOf(String(request.step)), gid: owner.gid, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let sudo = false
    child.stdout.setEncoding("utf8").on("data", data => send({ o: data }))
    child.stderr.setEncoding("utf8").on("data", data => {
      if (/(^|\s)sudo: /m.test(data)) sudo = true
      send({ e: data })
    })
    child.once("error", error => { send({ error: error.message }); connection.end() })
    child.once("close", (exit, signal) => {
      // What the command wrote is the next command's, and the CLI's, before it hears the exit.
      share()
      if (sudo && exit !== 0) send({ e: "\neffect-ci: this host has no sudo: Cloudflare runs containers with no_new_privs, and each" +
        " step runs as a user of its own. Install system packages with CI.image(...), a Dockerfile for the workflow.\n" })
      send({ exit, signal })
      connection.end()
    })
  })
  connection.on("close", () => { if (child?.pid && child.exitCode === null && child.signalCode === null) stop(child.pid) })
})

server.listen(socket, () => {
  chownSync(socket, owner.uid, owner.gid)
  chmodSync(socket, 0o600)
  console.log("effect-ci: step users daemon on " + socket)
})
`
