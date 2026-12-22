import assert from "node:assert/strict"
import test from "node:test"
import { removeGitCredentialHelpers } from "./git-credential.ts"
import { runInfrastructure, runTeardown, setupText, teardownText, waitForGit, type SetupDependencies } from "./infrastructure.ts"

const url = "https://effect-ci.example.workers.dev"
const credentialsFile = "/home/me/.config/effect-ci/effect-ci.env"
const deployed = { host: "effect-ci", url, credentialsFile }
const githubActions = [
  "GitHub Actions (examples/github-actions-bridge), in your repository:",
  `  EFFECT_CI_REMOTE_URL     variable  ${url}`,
  `  CF_ACCESS_CLIENT_ID      secret    from ${credentialsFile}`,
  `  CF_ACCESS_CLIENT_SECRET  secret    from ${credentialsFile}`,
  `  gh variable set EFFECT_CI_REMOTE_URL --body ${url}`,
  `  (. ${credentialsFile} && printf %s "$CF_ACCESS_CLIENT_ID") | gh secret set CF_ACCESS_CLIENT_ID`,
  `  (. ${credentialsFile} && printf %s "$CF_ACCESS_CLIENT_SECRET") | gh secret set CF_ACCESS_CLIENT_SECRET`,
]
const jwt = (exp: number) => `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`
const now = () => Math.floor(Date.now() / 1000)
const source = { kind: "prebuilt", template: "/pkg/host", cliVersion: "0.0.0" } as const

/** `ci setup` with Cloudflare and the browser faked; returns what the person sees and which logins ran. */
const setup = async (args: string[], deps: Partial<SetupDependencies> & { format?: "text" | "json" } = {}) => {
  const lines: string[] = [], logins: Array<{ url: string; existingSession: boolean }> = [], deploys: unknown[] = []
  await runInfrastructure(args, { source, format: deps.format ?? "text" }, {
    deploy: async (_source, flags) => { deploys.push(flags); return flags.plan ? { plan: [{ action: "update", resource: "Host" }] } : deployed },
    interactive: true, accessToken: () => undefined, configured: () => undefined, ready: async () => {},
    login: async (url, existingSession) => { logins.push({ url, existingSession }) }, projectImage: async () => {}, pushUrl: () => `${url}/git/my-app.git`,
    ...deps, log: line => lines.push(...line.split("\n")),
  })
  return { lines, logins, deploys }
}

test("setup names the host, its URL, the next commands and the GitHub Actions values", () => {
  assert.equal(setupText(deployed), [
    `Effect CI host effect-ci is deployed at ${url}`,
    `Agent token: ${credentialsFile}`,
    "",
    "Next:",
    `  ci login ${url}`,
    `  git push ${url}/git/<repo>.git main    # or: ci push`,
    "",
    ...githubActions,
  ].join("\n"))
})

test("setup in a terminal signs in to the host it deployed", async () => {
  const { lines, logins } = await setup([])
  assert.deepEqual(logins, [{ url, existingSession: false }])
  assert.deepEqual(lines, [
    `Effect CI host effect-ci is deployed at ${url}`,
    `Agent token: ${credentialsFile}`,
    `Signing in to ${url} (ci login)…`,
    "",
    "Next:",
    `  git push ${url}/git/my-app.git main    # or: ci push`,
    "",
    ...githubActions,
  ])
})

test("setup keeps a valid Access login for that exact host and never opens a browser for it", async () => {
  const signedIn = await setup([], { accessToken: () => jwt(now() + 3600), configured: () => `${url}/` })
  assert.deepEqual(signedIn.logins, [])
  assert.ok(signedIn.lines.includes(`Already signed in to ${url}.`))

  // A valid session, but another host is remembered: verify it without a browser and remember this one.
  const other = await setup([], { accessToken: () => jwt(now() + 3600), configured: () => "https://other.example" })
  assert.deepEqual(other.logins, [{ url, existingSession: true }])

  // An expired session signs in again.
  const expired = await setup([], { accessToken: () => jwt(now() - 10), configured: () => url })
  assert.deepEqual(expired.logins, [{ url, existingSession: false }])
})

test("setup without a terminal, with --format=json or --plan never signs in", async () => {
  const headless = await setup([], { interactive: false })
  assert.deepEqual(headless.logins, [])
  assert.equal(headless.lines.join("\n"), setupText(deployed, `${url}/git/my-app.git`))

  const json = await setup(["--format=json"], { format: "json" })
  assert.deepEqual(json.logins, [])
  assert.deepEqual(JSON.parse(json.lines.join("\n")), { ok: true, command: "setup", ...deployed, githubActions: {
    variables: { EFFECT_CI_REMOTE_URL: url },
    secrets: { CF_ACCESS_CLIENT_ID: credentialsFile, CF_ACCESS_CLIENT_SECRET: credentialsFile },
    commands: githubActions.slice(4).map(line => line.trim()),
  } })

  const plan = await setup(["--plan"])
  assert.deepEqual(plan.logins, [])
  assert.deepEqual(plan.deploys, [{ plan: true, adopt: false }])
  assert.deepEqual(plan.lines, ["Planned changes:", "  update Host"])
})

test("a failed sign-in after deploying says the host is up and how to finish", async () => {
  await assert.rejects(setup([], { login: async () => { throw new Error("cf access login https://effect-ci.example.workers.dev failed") } }),
    new RegExp(`host is deployed, but signing in failed: cf access login .* failed\\nRun: ci login ${url}`))
})

test("GitHub Actions commands quote an unusual credentials path and never contain secret values", () => {
  const text = setupText({ ...deployed, credentialsFile: "/Users/me/My Config/effect-ci.env" })
  assert.match(text, /\(\. '\/Users\/me\/My Config\/effect-ci\.env' && printf %s "\$CF_ACCESS_CLIENT_SECRET"\) \| gh secret set CF_ACCESS_CLIENT_SECRET/)
  assert.doesNotMatch(text, /CLIENT_SECRET=|--body "\$CF_ACCESS|set -a/)
})

test("setup --plan lists only planned changes", () => {
  assert.equal(setupText({ plan: [{ action: "noop", resource: "Access" }, { action: "update", resource: "Host" }] }),
    "Planned changes:\n  update Host\n  (1 unchanged)")
  assert.equal(setupText({ plan: [{ action: "noop", resource: "Access" }] }), "No changes.")
})

test("teardown lists what setup created and deletes it only with --yes", async () => {
  const calls: Array<{ confirm: boolean; name: string | undefined }> = []
  const teardown = async (args: string[]) => {
    const lines: string[] = []
    await runTeardown(args, { source, format: "text" }, {
      destroy: async (_source, { confirm }) => {
        calls.push({ confirm, name: process.env.EFFECT_CI_WORKER_NAME })
        return { host: "scratch", removed: confirm, plan: [{ action: "delete", resource: "Host" }, { action: "delete", resource: "Access" }] }
      },
      removeHelpers: host => [`credential.https://${host}.me.workers.dev.helper`],
      log: line => lines.push(...line.split("\n")),
    })
    return lines
  }
  const previous = process.env.EFFECT_CI_WORKER_NAME
  try {
    assert.deepEqual(await teardown(["--name", "scratch"]), ["Host scratch would remove:", "  delete Host", "  delete Access", "",
      "Kept: Artifacts repositories (your pushed code).", "Kept: Workers your projects deployed.", "", "Delete them:", "  ci teardown --name scratch --yes"])
    const removed = await teardown(["--name", "scratch", "--yes"])
    assert.equal(removed[0], "Removed git credential.https://scratch.me.workers.dev.helper")
    assert.equal(removed[1], "Removed host scratch:")
    assert.deepEqual(calls, [{ confirm: false, name: "scratch" }, { confirm: true, name: "scratch" }])
    await assert.rejects(teardown(["--name", "", "--yes"]), /--name needs a host name/)
    assert.equal(calls.length, 2)
  } finally { if (previous === undefined) delete process.env.EFFECT_CI_WORKER_NAME; else process.env.EFFECT_CI_WORKER_NAME = previous }
  assert.equal(teardownText({ host: "effect-ci", removed: false, plan: [] }), "Nothing recorded for host effect-ci in ~/.config/effect-ci (a host deployed with EFFECT_CI_STATE_STORE=cloudflare keeps its record in the account).")
  assert.equal(teardownText({ host: "gone", recorded: false, removed: true, plan: [{ action: "delete", resource: "image gone-ci-images" }] }).split("\n")[0],
    "Removed what is left of host gone, which has no record and no Worker:")
})

test("teardown names the Artifacts commands for the repositories it keeps", () => {
  assert.deepEqual(teardownText({ host: "scratch", removed: true, artifactsNamespace: "scratch", plan: [{ action: "delete", resource: "Host" }] }).split("\n").slice(3, 7), [
    "Kept: Artifacts repositories (your pushed code) in namespace scratch. To delete them too:",
    "  cf artifacts namespaces repos list --namespace scratch",
    "  cf artifacts namespaces repos delete <repo> --namespace scratch --force    # each repo",
    "Keep the namespace itself: Artifacts never reactivates a deleted one, so a host set up again under this name could not receive pushes.",
  ])
})

test("setup waits until the new host answers Git instead of workers.dev's 404", async () => {
  const statuses = [404, 404, 401], seen: string[] = []
  await waitForGit(url, (async (input: URL) => { seen.push(String(input)); return new Response(null, { status: statuses.shift()! }) }) as typeof fetch, 1000, 1)
  assert.equal(seen.length, 3)
  assert.equal(seen[0], `${url}/git/setup-probe.git/info/refs?service=git-upload-pack`)
  await assert.rejects(waitForGit(url, (async () => new Response(null, { status: 404 })) as typeof fetch, 20, 1), /Git route is not answering yet/)
})

test("teardown removes only the torn-down host's workers.dev credential helpers", () => {
  const calls: string[][] = []
  const removed = removeGitCredentialHelpers("effect-ci-fresh9", args => {
    calls.push([...args])
    return args.includes("--get-regexp") ? "credential.https://effect-ci-fresh9.me.workers.dev.helper\ncredential.https://effect-ci-fresh9.me.workers.dev.helper\n" : ""
  })
  assert.deepEqual(removed, ["credential.https://effect-ci-fresh9.me.workers.dev.helper"])
  assert.equal(calls[0]!.at(-1), "^credential\\.https://effect-ci-fresh9\\.[a-z0-9-]+\\.workers\\.dev\\.helper$")
  assert.deepEqual(calls[1], ["config", "--global", "--unset-all", "credential.https://effect-ci-fresh9.me.workers.dev.helper"])
  assert.deepEqual(removeGitCredentialHelpers("bad name; rm", () => { throw Error("never") }), [])
})

test("setup in a terminal builds the project's image once signed in; its failure doesn't fail setup, and a script gets no build", async () => {
  const built: string[] = []
  const signedIn = await setup([], { projectImage: async (host, log) => { built.push(host); log("building the image") } })
  assert.deepEqual(built, [url])
  assert.ok(signedIn.lines.indexOf("building the image") > signedIn.lines.findIndex(line => line.startsWith("Signing in")))
  const failed = await setup([], { projectImage: async () => { throw new Error("no git") } })
  assert.ok(failed.lines.includes("The project's image was not built: no git"))
  assert.ok(failed.lines.includes("Next:"))
  await setup([], { interactive: false, projectImage: async () => { built.push("headless") } })
  assert.deepEqual(built, [url])
})
