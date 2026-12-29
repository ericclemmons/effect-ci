import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import { parse } from "@babel/parser"
import { pages, root, sidebar } from "../src/repository.mjs"

/** Runtime (value) exports of a TypeScript module; types are documented by their values. */
export const valueExports = (path) => parse(readFileSync(resolve(root, path), "utf8"), { sourceType: "module", plugins: ["typescript"] })
  .program.body.filter(node => node.type === "ExportNamedDeclaration" && node.exportKind !== "type")
  .flatMap(({ declaration, specifiers }) => [
    ...(declaration && !declaration.type.startsWith("TS") && !declaration.declare
      ? declaration.id ? [declaration.id.name] : declaration.declarations.map(item => item.id.name) : []),
    ...specifiers.filter(item => item.exportKind !== "type").map(item => item.exported.name),
  ])

const referencePages = () => {
  const links = sidebar().find(group => group.label === "Reference").items
    .flatMap(item => item.items ? item.items.map(child => child.link) : [item.link])
  const ids = new Set(links.map(link => link.split("#")[0].replace(/^\/|\/$/g, "")))
  return pages().filter(page => ids.has(page.id))
}

const mentions = (body, name) => new RegExp(`(CI\\.|\`|#symbol=)${name}\\b`).test(body)

test("every public export is mentioned on a Reference page", () => {
  const reference = referencePages().map(page => page.body).join("\n")
  const manifest = JSON.parse(readFileSync(resolve(root, "packages/effect-ci/package.json"), "utf8"))
  // `effect-ci/internal` holds runtime internals for hosts and runners, not the public API.
  const subpaths = Object.keys(manifest.exports).filter(path => ![".", "./package.json", "./internal"].includes(path))
    .map(path => `effect-ci/${path.slice(2)}`)
  const missing = [
    ...valueExports("packages/ci/src/index.ts").filter(name => !mentions(reference, name)).map(name => `CI.${name}`),
    ...subpaths.filter(path => !reference.includes(path)),
  ]
  assert.deepEqual(missing, [], `Undocumented public API (mention each as \`CI.name\` on a Reference page):\n  ${missing.join("\n  ")}`)
})

/** Value exports with what they are, following `export { name } from "./module.ts"`. */
const exportKinds = (path) => {
  const source = parse(readFileSync(resolve(root, path), "utf8"), { sourceType: "module", plugins: ["typescript"] })
  const kindOf = (init) => !init ? "value"
    : ["ArrowFunctionExpression", "FunctionExpression"].includes(init.type) ? "function"
    : init.type === "ClassExpression" ? "class"
    : init.type.startsWith("TS") && init.expression ? kindOf(init.expression) : "value"
  return source.program.body.filter(node => node.type === "ExportNamedDeclaration" && node.exportKind !== "type")
    .flatMap(({ declaration, specifiers, source: from }) => [
      ...!declaration || declaration.type.startsWith("TS") || declaration.declare ? []
        : declaration.type === "ClassDeclaration" ? [{ name: declaration.id.name, kind: "class" }]
        : declaration.type === "FunctionDeclaration" ? [{ name: declaration.id.name, kind: "function" }]
        : declaration.declarations.map(item => ({ name: item.id.name, kind: kindOf(item.init) })),
      ...specifiers.filter(item => item.exportKind !== "type").map(item => {
        const local = from ? exportKinds(resolve(dirname(resolve(root, path)), from.value)).find(entry => entry.name === item.local.name) : undefined
        return { name: item.exported.name, kind: local?.kind ?? "value" }
      }),
    ])
}

test("exports follow Effect casing: PascalCase types, classes, services and namespaces; camelCase functions and values", () => {
  const pascal = name => /^[A-Z]/.test(name)
  const wrong = ["packages/ci/src/index.ts", "packages/ci/src/internal.ts"].flatMap(path => exportKinds(path)
    .filter(({ name, kind }) => (kind === "function" && pascal(name)) || (kind === "class" && !pascal(name)))
    .map(({ name, kind }) => `${path}: ${name} (${kind})`))
  assert.deepEqual(wrong, [], `Rename these exports:\n  ${wrong.join("\n  ")}`)
})

test("every ci command and flag in --help is in the CLI README", () => {
  const source = readFileSync(resolve(root, "packages/cli/src/index.ts"), "utf8")
  const help = source.match(/const help = \(workflowId: string\): string => `([\s\S]*?)`\n/)?.[1]
  assert.ok(help, "help text not found in packages/cli/src/index.ts")
  const readme = readFileSync(resolve(root, "packages/cli/README.md"), "utf8")
  const commands = [...new Set([...help.matchAll(/^ {2}ci ([a-z]+)\b/gm)].map(([, name]) => name))]
  const flags = [...new Set([...help.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map(([flag]) => flag))]
  const missing = [
    ...commands.filter(name => !new RegExp(`(?<![\\w-])ci ${name}\\b`).test(readme)).map(name => `ci ${name}`),
    ...flags.filter(flag => !new RegExp(`${flag}(?![a-z-])`).test(readme)),
  ]
  assert.deepEqual(missing, [], `Document these in packages/cli/README.md:\n  ${missing.join("\n  ")}`)
})

/** Variables the code reads that users never set. Each needs a reason. */
const internalEnvironment = {
  EFFECT_CI_SERVICE_TOKEN_VERSION: "named by setup's own error, when the agent token's secret is gone from this computer",
  EFFECT_CI_API_TOKEN: "the bearer a host makes for one request it already let in (remote-identity.ts); the CLI also reads it as EFFECT_CI_REMOTE_TOKEN",
  EFFECT_CI_DETAILS_URL: "set on the host Worker by its deploy: the Cloudflare dashboard's page of a run (infrastructure.ts)",
  EFFECT_CI_ACTIONS: "set by .github/workflows/effect-ci.yml for packages/github/run.run.ts",
  EFFECT_CI_GROUP: "set by .github/workflows/effect-ci.yml when one workflow is split over several jobs",
  EFFECT_CI_APPROVAL_LINK_TTL_MS: "testing only: shortens a local run's approval links to show an expired one",
  EFFECT_CI_LOOK: "set by a host around its check: the folder with the helper that looks at the checkout for the CLI, beside its trace (folder-look.ts)",
  EFFECT_CI_TURN_SILENCE_MS: "testing only: shortens the ten silent minutes after which a server beside its tests fails (folder-turns.ts)",
  EFFECT_CI_APPROVED_REQUEST_DEPLOY: "example of EFFECT_CI_APPROVED_REQUEST_<STEP>, set by the host on an approved rerun: binds the step's approval to the request key the approver saw (standalone-program.ts)",
  EFFECT_CI_APP_SLUG: "set by .github/workflows/effect-ci.yml from the GitHub App token step",
  EFFECT_CI_FIRST_BUDGET: "set on a new host's Worker by its first deploy, and kept: its budget until ci setup --budget writes another (apps/effect-ci/budget.ts)",
  EFFECT_CI_BUDGET: "Worker secret ci setup --budget writes: the host's monthly budget (apps/effect-ci/budget.ts)",
  EFFECT_CI_CACHE_READS: "set by the host per command: the task cache namespaces its cache.ci grant reads (standalone-worker.ts)",
  EFFECT_CI_CACHE_WRITE: "set by the host per command: the task cache namespace its cache.ci grant writes (standalone-worker.ts)",
  EFFECT_CI_CONTAINERS_TOKEN: "set by infrastructure.ts prepareDeployment to \"off\" when the cf login may not create the account's Containers token; the stack then skips it",
  EFFECT_CI_ENV_UNSET: "set by the host per command: the names its steps ask for that nobody set (secret-grants.ts)",
  EFFECT_CI_ENV_WITHHELD: "set by the host per command: the names its steps ask for that this run may not have (secret-grants.ts)",
  EFFECT_CI_EOF: "heredoc delimiter in host commands, not a variable",
  EFFECT_CI_PLAN: "heredoc delimiter in the host's plan command, not a variable",
  EFFECT_CI_FAILED_CHECKS: "set by the host on a check's command: the run's checks that failed, for the steps the workflow asks for only then (standalone-program.ts)",
  EFFECT_CI_EVENT_FD: "pipe the CLI opens for runtime events to its child",
  EFFECT_CI_EXTERNAL_ID: "set by the repository's GitHub workflows to name a check run",
  EFFECT_CI_HOST_WORKSPACE: "set by the host on workspace commands",
  EFFECT_CI_HOST_CHECK: "marks the host command that runs one planned check, which the host supersedes by inputs",
  EFFECT_CI_INSTALL_TRACE: "tells the CLI in a host workspace where the host described its install",
  EFFECT_CI_HOST_EVIDENCE: "set by the host: where a hosted run reports its passing checks for receipts",
  EFFECT_CI_HOST_VARIABLES: "set by the host on a check: where its CLI writes the names of the plain variables the check read (branch-supersede.ts)",
  EFFECT_CI_CALLS: "set by the host on a check's command: the file its CLI writes the names and times of its own calls to, for ci profile (branch-supersede.ts)",
  EFFECT_CI_CLI_PACKAGE: "testing only: a host deploy run with it set runs an unreleased CLI tarball",
  EFFECT_CI_HOSTED_APPROVALS: "set by the host so the CLI reports approvals instead of prompting",
  EFFECT_CI_UNDO: "set by the host after a no: the one rollback step it runs may use what the steps before the question returned (passed-steps.ts)",
  EFFECT_CI_DEPENDENCY_KEY: "set by the host on a run that starts in its project's dependency image: the key the image must have",
  EFFECT_CI_DEPENDENCY_REASON: "set by the host on a run with no dependency image: why its checks install",
  EFFECT_CI_HOST_REPOSITORY: "set by the host on run commands: the repository on it this run is of, whose images a deploy may then remove (workflow-images.ts)",
  EFFECT_CI_LIVE_IMAGES: "set by infrastructure.ts prepareDeployment for its own stack: the images the live host has",
  EFFECT_CI_RUNS_IN_PROGRESS: "set by infrastructure.ts prepareDeployment for its own stack: 0 when no run may start one of the images it no longer needs",
  EFFECT_CI_UNNAMED_IMAGES: "set by infrastructure.ts prepareDeployment for its own stack: images its state has and the live host doesn't",
  EFFECT_CI_RUN_URL: "set on the host Worker by its deploy: its own page of a run, where Slack's and GitHub's links go",
  EFFECT_CI_HOST_VERSION: "set on the host Worker by its deploy: the effect-ci version that deployed it (`+<commit>` from source), which an older setup refuses to replace (live-settings.ts)",
  EFFECT_CI_OPERATORS_CHOSEN: "set by ci setup to what its flags name, of emails and members: only then does a deploy change who may sign in (sign-in.ts)",
  EFFECT_CI_MEMBERS: "set by ci setup --members and --no-members, and by infrastructure.ts prepareDeployment to what its stack writes (sign-in.ts)",
  EFFECT_CI_IMAGE: "set by the host: the image a run is in, for CI.image",
  EFFECT_CI_ALWAYS_CHECK: "set by the host in the command of a CI.always check: no earlier pass counts for it (internal.ts)",
  EFFECT_CI_CUSTOM_IMAGE: "set on the host Worker by its deploy: the --image it was set up with, which the next setup reads back (live-settings.ts)",
  EFFECT_CI_IMAGES: "set on the host Worker by its deploy: the images it built",
  EFFECT_CI_REGISTRY_PASSWORD: "set by the host on an image build's push step only",
  EFFECT_CI_REGISTRY_REPOSITORY: "set by the host on an image build's push step only",
  EFFECT_CI_REGISTRY_USER: "set by the host on an image build's push step only",
  EFFECT_CI_LOCAL: "guard the CLI sets when it hands off to a project-installed effect-ci",
  EFFECT_CI_OIDC_TOKEN: "minted by `effect-ci oidc` for its child command",
  EFFECT_CI_REQUIRE_STEPS: "set by .github/workflows/effect-ci.yml from its require-steps input, for packages/github/run.run.ts: a run with no steps fails",
  EFFECT_CI_SECRET: "the start of EFFECT_CI_SECRET_<NAME>, the Worker secret ci secrets writes (apps/effect-ci/src/stored-secrets.ts)",
  EFFECT_CI_SECRETS: "set on the host Worker by its deploy: it reads secrets as ci secrets stores them (apps/effect-ci/secrets.ts)",
  EFFECT_CI_SHA: "set by the repository's GitHub workflows for packages/github/run.run.ts",
  EFFECT_CI_INSTALL: "marks what a traced install script started, to find processes it left running",
  EFFECT_CI_TRACED: "marks commands already under the file tracer",
  EFFECT_CI_PLAN_CHECK: "marks the host command that plans in a Container: traced like a check, and never answered from an earlier run (internal.ts)",
  EFFECT_CI_UNTRACED_CHECK: "marks a host check whose command runs untraced (trace: false)",
  EFFECT_CI_ALWAYS_WHY: "in the command of such a check: which step makes it run every time, for people",
  EFFECT_CI_ANSWER: "set by the host in a question's own command: the file it reads the CI.always step's answer from",
  EFFECT_CI_ANSWERS: "set by the host in a check's command: the file with what the run's CI.always questions answered",
  EFFECT_CI_CONTAINER_MIB: "set by the host on a check's command: the memory its Container started with, so the CLI stops a step that asks for more (Container in packages/ci/src/index.ts)",
  EFFECT_CI_BROUGHT: "set by the host in a deploy's command: where the files of a build that passed earlier are, or why the build runs (kept-build.ts)",
  EFFECT_CI_APPROVAL_CHECK: "marks a host check that asks for an approval, or waits for one (internal.ts)",
  EFFECT_CI_AFTER_SECRETS: "marks a host check that comes after one with a secret: its earlier pass goes by the order (internal.ts)",
  EFFECT_CI_TRUSTED_EVIDENCE: "set by the host for trusted check evidence",
  EFFECT_CI_VITE_TASKS: "output marker the CLI parses from its Vite+ probe, not a variable",
  EFFECT_CI_WORKFLOW: "set by the repository's GitHub workflows for packages/github/run.run.ts",
}

test("every EFFECT_CI_* variable the code reads is documented or listed as internal", () => {
  const files = (patterns) => execFileSync("git", ["ls-files", "-z", "--", ...patterns], { cwd: root, encoding: "utf8" })
    .split("\0").filter(Boolean)
  const names = (patterns) => new Set(files(patterns)
    .flatMap(path => [...readFileSync(resolve(root, path), "utf8").matchAll(/\bEFFECT_CI_[A-Z0-9_]*[A-Z0-9]/g)].map(([name]) => name)))
  const read = names(["*.ts", "*.mts", "*.mjs", "*.js", ":!*.test.*", ":!*.oracle.*", ":!apps/effect-ci/models/**", ":!**/verification/**"])
  const documented = names(["*.md"])
  const missing = [...read].filter(name => !documented.has(name) && !(name in internalEnvironment)).sort()
  assert.deepEqual(missing, [], `Document these in a README (or add them to internalEnvironment with a reason):\n  ${missing.join("\n  ")}`)
  const stale = Object.keys(internalEnvironment).filter(name => !read.has(name) || documented.has(name))
  assert.deepEqual(stale, [], "internalEnvironment lists variables the code no longer reads, or that are documented")
})

test("user examples read the event with CI.Event.$is or $match, never ._tag", () => {
  const paths = execFileSync("git", ["ls-files", "-z", "--", "*.md", "examples/*/.agents/**.ts", ".agents/**.ts",
    ":!*.test.*", ":!*.oracle.*", ":!apps/effect-ci/models/**", ":!**/verification/**", ":!**/CHANGELOG.md"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean)
  const found = paths.flatMap(path => readFileSync(resolve(root, path), "utf8").split("\n")
    .flatMap((line, index) => /\._tag\b/.test(line) ? [`${path}:${index + 1}: ${line.trim()}`] : []))
  assert.deepEqual(found, [], "Use CI.Event.$is(\"Push\")(event) or CI.Event.$match(event, {...}) instead of ._tag")
})
