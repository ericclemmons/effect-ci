/**
 * Whether Docker ran a container since `started` was written, just before the check. The daemon isn't the check's child and
 * nor are its containers, so the tracer sees nothing of what they read, nor who asked them to: the daemon itself says what it
 * did. Whatever it can't say counts as yes: no answer, a list it may have cut short, a daemon or socket that is newer than the check, or another
 * daemon that `DOCKER_HOST` names. Building an image is a no: the client reads the files and sends them, and it is traced.
 * Runs in the Container, from its text.
 */
export const dockerRan = async (fs: typeof import("node:fs"), http: typeof import("node:http"), env: NodeJS.ProcessEnv, started: string,
  { program, socket, pid } = { program: "/usr/sbin/dockerd", socket: "/var/run/docker.sock", pid: "/var/run/docker.pid" }): Promise<boolean> => {
  if (env.DOCKER_HOST && !/^unix:\/\/(\/var)?\/run\/docker\.sock$/.test(env.DOCKER_HOST)) return true
  if (!fs.existsSync(program) && !fs.existsSync(socket)) return false
  const get = (path: string) => new Promise<string>((resolve, reject) => {
    const asked = http.get({ socketPath: socket, path, agent: false, signal: AbortSignal.timeout(3000) }, answer => {
      let text = ""
      answer.setEncoding("utf8").on("data", more => { text += more }).on("error", reject).on("end", () => answer.statusCode === 200 ? resolve(text) : reject(Error(text)))
    }).on("error", reject)
    asked.end()
  })
  try {
    const since = fs.statSync(started).mtimeMs
    // Started again, or another in its place: what it did before is lost.
    if ([socket, pid].some(path => { const { mtimeMs, ctimeMs } = fs.statSync(path); return Math.max(mtimeMs, ctimeMs) >= since })) return true
    const [events, running] = await Promise.all([get(`/events?since=1&until=${((Date.now() + 5) / 1000).toFixed(3)}`), get("/containers/json")])
    if ((JSON.parse(running) as ReadonlyArray<unknown>).length) return true
    const did = events.split("\n").filter(Boolean).map(line => JSON.parse(line) as { readonly Type: string; readonly timeNano: number }).map(({ Type, timeNano }) => ({ Type, at: timeNano / 1e6 }))
    // The daemon keeps its last 256: the oldest must be from before the check.
    if (did.length >= 256 && !did.some(({ at }) => at < since)) return true
    return did.some(({ Type, at }) => !(at < since) && !["image", "builder", "network", "volume"].includes(Type))
  } catch { return true }
}
