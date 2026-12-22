import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { budgetCommand } from "@effect-ci/app/budget-change"
import type { HostBudget } from "@effect-ci/app/budget"
import { removeGitCredentialHelpers } from "./git-credential.ts"
import { runInfrastructure, runTeardown, setupText, teardownText, waitForGit, waitForSignIn, type SetupDependencies } from "./infrastructure.ts"
import { hostRepository } from "./push.ts"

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

const mine = { asked: false, origin: url } as const
const spending = { budget: 10, used: 1.349, since: Date.UTC(2026, 11, 4), resets: Date.UTC(2027, 0, 4) } as const
const change = "ci setup --name effect-ci --budget 25"
const budgetLines = ["Budget: $10 a month. At $8 pushes warn; at $10 new ones are refused.",
  "Used:   $1.35 since Dec 4, by this host's Containers (its own estimate, not Cloudflare's bill). Resets Jan 4.", "Change: ci setup --name effect-ci --budget 25    (or: --budget off)"]

/** `ci setup` with Cloudflare and the browser faked; returns what the person sees and which logins ran. */
const setup = async (args: string[], deps: Partial<SetupDependencies> & { format?: "text" | "json" } = {}) => {
  const budgets: unknown[] = [], lines: string[] = [], logins: Array<{ url: string; existingSession: boolean }> = [], deploys: unknown[] = [], asks: boolean[] = []
  delete process.env.EFFECT_CI_WORKER_NAME
  await runInfrastructure(args, { source, format: deps.format ?? "text" }, {
    deploy: async (_source, { ask, ...flags }) => { asks.push(ask !== undefined); deploys.push(flags); return flags.plan ? { plan: [{ action: "update", resource: "Host" }] } : deployed },
    interactive: true, accessToken: () => undefined, configured: () => undefined, ready: async () => {}, signInReady: async () => {},
    host: asked => ({ name: asked ?? "effect-ci", ...mine }), link: () => undefined, login: async (url, existingSession) => { logins.push({ url, existingSession }) }, projectImage: async () => {}, repository: () => undefined, pushUrl: () => `${url}/git/my-app.git`,
    budget: async (host, ...asked) => { budgets.push([host, ...asked]); return { host, ...spending, change: budgetCommand(host, asked[0] ?? spending.budget), ...(asked[0] === undefined ? { changed: false } : { budget: asked[0], was: 10, changed: true }) } },
    ...deps, log: line => lines.push(...line.split("\n")),
  })
  return { lines, logins, deploys, budgets, asks }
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
    ...budgetLines,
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
  assert.equal(headless.lines.join("\n"), setupText(deployed, `${url}/git/my-app.git`).replace("\n\n", `\n${budgetLines.join("\n")}\n\n`))

  const json = await setup(["--format=json"], { format: "json" })
  assert.deepEqual(json.logins, [])
  assert.deepEqual(JSON.parse(json.lines.join("\n")), { ok: true, command: "setup", ...deployed, githubActions: {
    variables: { EFFECT_CI_REMOTE_URL: url },
    secrets: { CF_ACCESS_CLIENT_ID: credentialsFile, CF_ACCESS_CLIENT_SECRET: credentialsFile },
    commands: githubActions.slice(4).map(line => line.trim()),
  }, budget: { host: "effect-ci", ...spending, changed: false, change } })

  const plan = await setup(["--plan"])
  assert.deepEqual(plan.logins, [])
  assert.deepEqual(plan.deploys, [{ plan: true, project: { name: "effect-ci", ...mine }, budget: undefined }])
  assert.deepEqual(plan.lines, ["Planned changes:", "  update Host"])
})

test("setup --budget alone changes only the budget", async () => {
  const raised = await setup(["--budget", "25"])
  assert.deepEqual([raised.deploys, raised.logins, raised.budgets], [[], [], [["effect-ci", 25, { plan: false, project: { name: "effect-ci", ...mine } }]]])
  assert.deepEqual(raised.lines, ["Budget: $25 a month (was $10 a month). At $20 pushes warn; at $25 new ones are refused.", budgetLines[1],
    "Change: ci setup --name effect-ci --budget 50    (or: --budget off)", "Nothing else was changed."])
  const off = await setup(["--name", "team", "--budget", "off", "--plan"])
  assert.deepEqual([off.deploys, off.budgets], [[], [["team", "off", { plan: true, project: { name: "team", ...mine } }]]])
  assert.deepEqual([off.lines[0], ...off.lines.slice(-2)], ["Budget: off (was $10 a month).", "Change: ci setup --name team --budget 25", "Planned: nothing was changed."])
  const same = await setup(["--budget", "10"], { budget: async host => ({ host, ...spending, changed: false, change }) })
  assert.equal(same.lines.at(-1), "It already was: nothing was changed.")
  const json = await setup(["--budget=25", "--format=json"])
  assert.deepEqual(JSON.parse(json.lines.join("")), { ok: true, command: "setup", budget: { host: "effect-ci", ...spending, budget: 25, was: 10, changed: true, change: "ci setup --name effect-ci --budget 50" } })
  for (const value of ["0", "-5", "abc", "", "1e3", "5.123"]) await assert.rejects(setup([`--budget=${value}`]), /--budget takes dollars a month, such as 25, or off/)
})

test("setup sets a budget only with --budget, shows it every time, and says how to change it", async () => {
  assert.deepEqual((await setup([])).budgets, [["effect-ci", undefined]])
  assert.deepEqual((await setup(["--plan"])).budgets, [])
  const both = await setup(["--max-runs", "5", "--budget", "75"])
  assert.deepEqual([both.budgets, both.deploys], [[["effect-ci", 75]], [{ plan: false, project: { name: "effect-ci", ...mine }, budget: 75 }]])
  const lines = async (budget: Omit<HostBudget, "host" | "changed" | "change">) => (await setup([], { budget: async host => ({ host, ...budget, changed: false, change }) })).lines.slice(2, 6)
  assert.deepEqual((await lines(spending)).slice(0, 3), budgetLines)
  assert.deepEqual(await lines({ used: 3, since: spending.since, resets: Date.UTC(2027, 0, 1), calendar: true }), ["Budget: none.", budgetLines[1]!.replace("$1.35", "$3.00").replace("Jan 4", "Jan 1"),
    "        It counts calendar months: the account's billing day isn't known.", budgetLines[2]])
  assert.deepEqual((await lines({})).slice(0, 2), ["Budget: not read: the host didn't answer this computer.", budgetLines[2]])
  const budget = async () => { throw Error("Cloudflare API failed with HTTP 500") }
  await assert.rejects(setup(["--max-runs", "5", "--budget", "75"], { budget }), /The host is deployed, but its budget wasn't set: Cloudflare API failed with HTTP 500/)
  assert.ok((await setup([], { budget })).lines.includes("Next:"), "a budget that can't be read doesn't fail setup")
})

test("setup says what remote it added, and that the Container limit is per host", async () => {
  const { lines } = await setup(["--name", "team"], { link: origin => `${origin}/git/my-app.git`, deploy: async () => ({ ...deployed, maxContainers: 20 }) })
  assert.ok(lines.includes(`Added Git remote cloudflare → ${url}/git/my-app.git`))
  assert.ok(lines.includes("Limit:  20 Containers at once. Each host has its own limit and budget."))
  // A name only made from the project's never changes the budget of a host that is there.
  await assert.rejects(setup(["--budget", "25"], { host: () => ({ name: "effect-ci-app", asked: false }) }), /This project has no host yet[^]*--name <host> --budget 25/)
})

test("a failed sign-in after deploying says the host is up and how to finish", async () => {
  await assert.rejects(setup([], { login: async () => { throw new Error("cf access login https://effect-ci.example.workers.dev failed") } }),
    new RegExp(`host is deployed, but signing in failed: cf access login .* failed\\nRun: ci login ${url}`))
})

/** A new host: `answer` says, per connection, whether the server it reaches already knows the Access application. */
const newHost = async (t: { after: (end: () => void) => void }, answer: (connection: number) => boolean) => {
  let connections = 0
  const server = createServer((_request, response) => {
    if (answer(++connections)) response.writeHead(302, { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/host?kid=aud" }).end()
    else response.writeHead(200).end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, connections: () => connections }
}

test("setup signs in only once every connection to the new host is sent to the Access sign-in", async t => {
  // Round one: no server knows the application. Round two: one of five still doesn't. Then all do.
  const host = await newHost(t, connection => connection > 5 && connection !== 8)
  const connectionsAtLogin: number[] = []
  const { lines } = await setup([], { deploy: async () => ({ ...deployed, url: host.url }),
    signInReady: (at, log) => waitForSignIn(at, log, { delayMs: 60, quietMs: 30 }), login: async () => { connectionsAtLogin.push(host.connections()) } })
  assert.deepEqual(connectionsAtLogin, [15])
  const waiting = lines.indexOf(`Waiting for ${new URL(host.url).host} to be ready…`)
  assert.equal(lines.indexOf(`Signing in to ${host.url} (ci login)…`), waiting + 1)
  assert.equal(lines.filter(line => line.startsWith("Waiting for")).length, 1)

  const ready = await newHost(t, () => true), said: string[] = []
  await waitForSignIn(ready.url, line => said.push(line))
  assert.deepEqual([ready.connections(), said], [5, []], "a host that is ready is asked once, without a word")
})

test("a host that never asks for a sign-in ends with how to finish, and opens no browser", async t => {
  const host = await newHost(t, () => false), logins: string[] = []
  await assert.rejects(setup([], { deploy: async () => ({ ...deployed, url: host.url }),
    signInReady: (at, log) => waitForSignIn(at, log, { timeoutMs: 60, delayMs: 10 }), login: async at => { logins.push(at) } }),
    new RegExp(`host is deployed, but signing in failed: .* doesn't ask for a sign-in yet\\nRun: ci login ${host.url}`))
  assert.deepEqual(logins, [])
})

test("a cancelled sign-in is not tried again", async t => {
  const host = await newHost(t, () => true)
  let logins = 0
  await assert.rejects(setup([], { deploy: async () => ({ ...deployed, url: host.url }), signInReady: waitForSignIn,
    login: async () => { logins++; throw new Error(`cf access login ${host.url} failed`) } }), /signing in failed: cf access login .* failed\nRun: ci login/)
  assert.deepEqual([logins, host.connections()], [1, 5])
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
        return { host: "scratch", projects: [], removed: confirm, plan: [{ action: "delete", resource: "Host" }, { action: "delete", resource: "Access" }] }
      },
      removeHelpers: host => [`credential.https://${host}.me.workers.dev.helper`],
      log: line => lines.push(...line.split("\n")),
    })
    return lines
  }
  const previous = process.env.EFFECT_CI_WORKER_NAME
  try {
    assert.deepEqual(await teardown(["--name", "scratch"]), ["Host scratch would remove:", "  delete Host", "  delete Access", "",
      "Kept: Artifacts repositories (your pushed code).", "", "Delete them:", "  ci teardown --name scratch --yes"])
    const removed = await teardown(["--name", "scratch", "--yes"])
    assert.equal(removed[0], "Removed git credential.https://scratch.me.workers.dev.helper")
    assert.equal(removed[1], "Removed host scratch:")
    assert.deepEqual(calls, [{ confirm: false, name: "scratch" }, { confirm: true, name: "scratch" }])
    await assert.rejects(teardown(["--name", "", "--yes"]), /--name needs a host name/)
    assert.equal(calls.length, 2)
  } finally { if (previous === undefined) delete process.env.EFFECT_CI_WORKER_NAME; else process.env.EFFECT_CI_WORKER_NAME = previous }
  assert.equal(teardownText({ host: "effect-ci", removed: false, plan: [] }), "Nothing recorded for host effect-ci in ~/.config/effect-ci (a host deployed with EFFECT_CI_STATE_STORE=cloudflare keeps its record in the account).")
})

test("at a terminal, teardown asks about the host, then about its live sites, keeping them unless told", async () => {
  for (const [answers, expected] of [[[true, false], "keep"], [[true, true], "delete"], [[false], undefined]] as const) {
    const asked: string[] = [], calls: Array<{ confirm: boolean; apps?: string | undefined }> = [], lines: string[] = []
    await runTeardown(["--name", "scratch"], { source, format: "text" }, {
      interactive: true,
      ask: async question => { asked.push(question); return answers[asked.length - 1] ?? false },
      destroy: async (_source, { confirm, apps }) => {
        calls.push({ confirm, apps })
        return { host: "scratch", projects: [], removed: confirm, deleted: confirm, plan: [{ action: "delete", resource: "Host" }],
          apps: [{ name: "walkthrough", proven: true, durableObjects: 1 }, { name: "blog", proven: false, why: "deployed by someone else after the host's last deploy", durableObjects: 0 }],
          ...confirm ? { appsDeleted: apps === "delete" ? ["walkthrough"] : [], ...apps ? { appsChoice: apps } : {} } : {} }
      },
      removeHelpers: () => [], unlink: () => false, log: line => lines.push(...line.split("\n")),
    })
    assert.deepEqual(asked, ["Delete host scratch?", ...answers[0] ? ["Delete this live site too (walkthrough)?"] : []])
    assert.deepEqual(calls, [{ confirm: false, apps: undefined }, ...expected ? [{ confirm: true, apps: expected }] : []])
    assert.ok(lines.includes("  walkthrough (its 1 Durable Object class and all their data go with it)"), lines.join("\n"))
    assert.ok(lines.includes("  blog: deployed by someone else after the host's last deploy"), lines.join("\n"))
    if (expected === "delete") assert.ok(lines.includes("Deleted the live sites host scratch deployed:"))
    if (expected === "keep") assert.ok(lines.includes("Kept live, deployed by host scratch:"))
  }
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
  const calls: string[][] = [], forgotten: string[] = []
  const removed = removeGitCredentialHelpers("effect-ci-fresh9", args => {
    calls.push([...args])
    return args.includes("--get-regexp") ? "credential.https://effect-ci-fresh9.me.workers.dev.helper\ncredential.https://effect-ci-fresh9.me.workers.dev.helper\n" : ""
  }, origin => { forgotten.push(origin) })
  assert.deepEqual(forgotten, ["https://effect-ci-fresh9.me.workers.dev"], "its sign-in is looked up again")
  assert.deepEqual(removed, ["credential.https://effect-ci-fresh9.me.workers.dev.helper"])
  assert.equal(calls[0]!.at(-1), "^credential\\.https://effect-ci-fresh9\\.[a-z0-9-]+\\.workers\\.dev\\.helper$")
  assert.deepEqual(calls[1], ["config", "--global", "--unset-all", "credential.https://effect-ci-fresh9.me.workers.dev.helper"])
  assert.deepEqual(removeGitCredentialHelpers("bad name; rm", () => { throw Error("never") }), [])
})

test("setup in a terminal builds the project's image once signed in; its failure doesn't fail setup, and a script or a host without images gets no build", async t => {
  const before = process.env.EFFECT_CI_DEPENDENCY_IMAGES
  t.after(() => { if (before === undefined) delete process.env.EFFECT_CI_DEPENDENCY_IMAGES; else process.env.EFFECT_CI_DEPENDENCY_IMAGES = before })
  const built: string[] = []
  // Off, as a host is unless its owner turned them on: not asked for, and not a word about it.
  for (const off of ["", "0"]) {
    process.env.EFFECT_CI_DEPENDENCY_IMAGES = off
    const { lines } = await setup([], { projectImage: async (host, log) => { built.push(host); log("building the image") } })
    assert.deepEqual(built, [])
    assert.ok(lines.includes("Next:"))
    assert.doesNotMatch(lines.join("\n"), /image/i)
  }
  // The deploy reads the host's own setting when this terminal has none.
  delete process.env.EFFECT_CI_DEPENDENCY_IMAGES
  const signedIn = await setup([], { deploy: async () => { process.env.EFFECT_CI_DEPENDENCY_IMAGES = "1"; return deployed }, projectImage: async (host, log) => { built.push(host); log("building the image") } })
  assert.deepEqual(built, [url])
  assert.ok(signedIn.lines.indexOf("building the image") > signedIn.lines.findIndex(line => line.startsWith("Signing in")))
  const failed = await setup([], { projectImage: async () => { throw new Error("no git") } })
  assert.ok(failed.lines.includes("The project's image was not built: no git"))
  assert.ok(failed.lines.includes("Next:"))
  await setup([], { interactive: false, projectImage: async () => { built.push("headless") } })
  assert.deepEqual(built, [url])
})

test("--email, --members and --no-members say what setup may change; it asks only a person", async t => {
  const before = { ...process.env }
  t.after(() => { process.env = before })
  const chosen = async (args: string[]) => {
    for (const key of ["OPERATORS_CHOSEN", "OPERATOR_EMAILS", "MEMBERS"]) delete process.env[`EFFECT_CI_${key}`]
    await setup(args)
    return [process.env.EFFECT_CI_OPERATORS_CHOSEN, process.env.EFFECT_CI_OPERATOR_EMAILS, process.env.EFFECT_CI_MEMBERS]
  }
  assert.deepEqual(await chosen([]), [undefined, undefined, undefined])
  assert.deepEqual(await chosen(["--members"]), ["members", undefined, "1"])
  assert.deepEqual(await chosen(["--no-members", "--email", "a@example.invalid", "--email", "b@example.invalid"]), ["emails,members", "a@example.invalid,b@example.invalid", "0"])
  await assert.rejects(setup(["--members", "--no-members"]), /not both/)
  assert.deepEqual([(await setup([])).asks, (await setup([], { interactive: false })).asks, (await setup(["--format=json"])).asks], [[true], [false], [false]])
})

test("setup names the project by the remote it has on that host, or by its own name", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-names-"))), project = join(root, "My App"), before = process.env.XDG_CONFIG_HOME
  t.after(() => { rmSync(root, { recursive: true, force: true }); if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before })
  process.env.XDG_CONFIG_HOME = root
  mkdirSync(join(root, "effect-ci")); mkdirSync(project)
  assert.equal(hostRepository(project, "shop"), undefined)
  execFileSync("git", ["init", "-q", project])
  execFileSync("git", ["-C", project, "remote", "add", "cloudflare", "https://shop.example.invalid/git/storefront.git"])
  assert.equal(hostRepository(project, "shop"), "my-app", "a host this computer doesn't know")
  writeFileSync(join(root, "effect-ci/shop.env"), "EFFECT_CI_REMOTE_URL=https://shop.example.invalid\n")
  writeFileSync(join(root, "effect-ci/other.env"), "EFFECT_CI_REMOTE_URL=https://other.example.invalid\n")
  assert.deepEqual([hostRepository(project, "shop"), hostRepository(project, "other")], ["storefront", "my-app"])
})

test("teardown says Removed only when nothing is left; otherwise what is, what it can still do, and whether to run it again", () => {
  const plan = [{ action: "delete", resource: "Host" }], left = [{ what: "3 Container snapshots", still: "storing them costs money" }]
  assert.deepEqual(teardownText({ host: "scratch", removed: false, deleted: true, again: true, stopped: "R2 refused", plan, left }).split("\n").slice(0, 5),
    ["Host scratch is not all gone. Still in the account:", "  3 Container snapshots: storing them costs money", "It stopped: R2 refused", "Go on with it:", "  ci teardown --name scratch --yes"])
  assert.match(teardownText({ host: "scratch", removed: false, deleted: true, plan, left }), /Delete by hand what you know is the host's\./)
  assert.match(teardownText({ host: "scratch", removed: false, plan: [], left }), /^Nothing recorded for host scratch [^]*\n {2}3 Container snapshots: /)
  assert.match(teardownText({ host: "scratch", removed: false, projects: [], plan, left }), /^Host scratch would remove:\n[^]*and stay:\n {2}3 Container snapshots: /)
})
