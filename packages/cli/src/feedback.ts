// `ci feedback`: paper cuts in effect-ci become GitHub issues. `ci feedback` tells an agent when and how; `ci feedback send`
// opens the issue with the person's own `gh`, or gives them GitHub's new-issue page filled in. Nothing goes anywhere else.
import { spawn, spawnSync } from "node:child_process"
import { arch, platform, release } from "node:os"
import { parseArgs } from "node:util"
import { cliVersion } from "./version.ts"

export const feedbackRepository = "ericclemmons/effect-ci"

const impacts = ["blocked", "worked_around", "friction"] as const
const types = ["bug", "friction", "feature", "docs"] as const

/** What an agent reads: when to send, what to leave out, and the one command. Also `ci feedback --help`. */
export const instructions = `# Effect CI feedback

Tell the Effect CI team about paper cuts in effect-ci: anything in the \`ci\` CLI, the host, ci.ts, or the docs that got in the way.

## When

Keep track while you work. Send near the end of the task when:
- a \`ci\` command failed and it was not the project's own code (a check that fails on a real bug is CI working);
- a message, plan or result confused you or the person, or they asked "why is it doing this?";
- you needed several tries, or a workaround, to get something done;
- a command, flag or piece of documentation you looked for does not exist;
- the person asks you to.

Skip it when everything went fine. Send at most once per task, one issue per problem. Never send to test it.

## What to leave out

The issue is public, on GitHub.
- No secrets, tokens, host or Worker names, URLs, account IDs, emails, names, or private repository names.
- No project code beyond the few lines that show the problem, with names changed.
- No full conversations: say what happened in a few sentences.

## How

1. Write it: what the person was trying to do, the command, what you expected, what happened, and what would have helped.
2. Show the person the issue (\`--dry-run\` prints it) and ask whether to post it. Post only after a clear yes: it goes out under their GitHub account.
3. Post it:

   ci feedback send --yes \\
     --title "<one line: the problem>" \\
     --command "<the ci command, such as push>" \\
     --impact blocked|worked_around|friction \\
     --type bug|friction|feature|docs \\
     --task "<what the person was trying to do>" \\
     --expected "<what should have happened>" \\
     --actual "<what happened, with the error code>" \\
     --workaround "<what you did instead, if anything>" \\
     --suggestion "<what would have helped>"

   With a signed-in \`gh\`, this opens the issue and prints its URL. Without one, it prints (and opens) GitHub's new-issue page filled in, for the person to post.
   The effect-ci version, Node.js version, operating system and your agent's name are added for you.
4. Tell the person what you posted, with the URL.

Other options: --repo <owner/name> (default ${feedbackRepository}), --web (always use the browser), --dry-run, --format=text|json.`

export interface FeedbackDependencies {
  readonly agent?: string
  /** Runs `gh` with these arguments and stdin, or says it is not there. */
  readonly gh?: (args: ReadonlyArray<string>, input?: string) => { readonly status: number | null; readonly stdout: string; readonly stderr: string }
  readonly open?: (url: string) => void
  readonly log?: (line: string) => void
}

const runGh: NonNullable<FeedbackDependencies["gh"]> = (args, input) => {
  const result = spawnSync("gh", args, { input, encoding: "utf8" })
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

const openUrl = (url: string) => {
  const child = spawn(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [url], { stdio: "ignore", detached: true })
  child.on("error", () => {})
  child.unref()
}

export class FeedbackUsage extends Error {
  readonly code = "CI_USAGE_ERROR"
}

/** The line every failed command ends with: where a paper cut goes. A check that fails on a real bug is CI working. */
export const feedbackHint = "effect-ci in the way, not your code? Tell us: ci feedback"

const issueBody = (values: { readonly [key: string]: string | boolean | undefined }, agent: string | undefined) => {
  const section = (heading: string, value: string | boolean | undefined) => typeof value === "string" && value ? [`### ${heading}`, "", value, ""] : []
  return [
    ...section("What I was trying to do", values.task),
    ...section("Command", typeof values.command === "string" && `\`ci ${values.command.replace(/^(?:ci|effect-ci)\s+/, "")}\``),
    ...section("Expected", values.expected),
    ...section("What happened", values.actual),
    ...section("Workaround", values.workaround),
    ...section("What would have helped", values.suggestion),
    ...section("Details", values.message),
    "### Environment",
    "",
    `| | |\n|---|---|`,
    `| Impact | ${values.impact ?? "not given"} |`,
    `| Type | ${values.type ?? "not given"} |`,
    `| effect-ci | ${cliVersion() ?? "unknown"} |`,
    `| Node.js | ${process.versions.node} |`,
    `| OS | ${platform()} ${release()} ${arch()} |`,
    `| Agent | ${agent ?? "none detected"} |`,
    "",
    "<sub>Sent with `ci feedback send`.</sub>",
  ].join("\n")
}

/** GitHub's new-issue page, filled in. GitHub refuses very long addresses, so a long body is cut. */
export const newIssueUrl = (repository: string, title: string, body: string) => {
  const url = (text: string) => `https://github.com/${repository}/issues/new?${new URLSearchParams({ title, body: text })}`
  let text = body
  while (url(text).length > 7500) text = `${text.slice(0, Math.floor(text.length * 0.9))}\n\n…(cut: too long for a link)`
  return url(text)
}

export const runFeedback = async (args: ReadonlyArray<string>, format: "text" | "json", dependencies: FeedbackDependencies = {}) => {
  const log = dependencies.log ?? console.log
  const print = (value: object) => log(JSON.stringify({ schemaVersion: 1, command: "feedback", ...value }, null, 2))
  const [sub, ...rest] = args
  if (sub === undefined || sub === "--help" || sub === "-h" || sub.startsWith("--format")) {
    if (format === "json") print({ ok: true, instructions, send: "ci feedback send --yes --title <title> --command <command> --impact <impact> --type <type> --task <task> --expected <expected> --actual <actual> --workaround <workaround> --suggestion <suggestion>" })
    else log(instructions)
    return
  }
  if (sub !== "send") throw new FeedbackUsage(`Unknown feedback command: ${sub}. Use ci feedback (instructions) or ci feedback send`)

  const { values } = parseArgs({
    args: [...rest], strict: true, allowPositionals: false, options: {
      title: { type: "string" }, command: { type: "string" }, impact: { type: "string" }, type: { type: "string" },
      task: { type: "string" }, expected: { type: "string" }, actual: { type: "string" }, workaround: { type: "string" },
      suggestion: { type: "string" }, message: { type: "string" }, repo: { type: "string" },
      yes: { type: "boolean" }, web: { type: "boolean" }, "dry-run": { type: "boolean" }, format: { type: "string" },
    },
  })
  if (!values.title?.trim()) throw new FeedbackUsage("ci feedback send needs --title: one line that names the problem. Run ci feedback for how to write it")
  if (!values.actual && !values.message) throw new FeedbackUsage("ci feedback send needs --actual (what happened) or --message. Run ci feedback for how to write it")
  if (values.impact && !(impacts as ReadonlyArray<string>).includes(values.impact)) throw new FeedbackUsage(`--impact is one of ${impacts.join(", ")}`)
  if (values.type && !(types as ReadonlyArray<string>).includes(values.type)) throw new FeedbackUsage(`--type is one of ${types.join(", ")}`)
  const repository = values.repo ?? feedbackRepository
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new FeedbackUsage("--repo takes owner/name")

  const title = values.title.trim(), body = issueBody(values, dependencies.agent)
  const url = newIssueUrl(repository, title, body)
  if (values["dry-run"] || (!values.yes && !values.web)) {
    const next = values["dry-run"] ? undefined : "Show the person this issue. Once they say yes, run the same command with --yes (or --web to post it themselves in the browser)."
    if (format === "json") print({ ok: true, sent: false, repository, title, body, url, ...(next ? { next } : {}) })
    else log([`Would open an issue on ${repository}:`, "", `# ${title}`, "", body, "", ...(next ? [next] : [`Or post it in the browser: ${url}`])].join("\n"))
    return
  }

  const gh = dependencies.gh ?? runGh
  if (!values.web && gh(["auth", "status"]).status === 0) {
    const created = gh(["issue", "create", "--repo", repository, "--title", title, "--body-file", "-"], body)
    const link = created.stdout.trim().split("\n").at(-1)
    if (created.status === 0 && link?.startsWith("https://")) {
      if (format === "json") print({ ok: true, sent: true, repository, title, url: link, next: "Tell the person you posted this issue, with its URL." })
      else log(`Opened ${link}`)
      return
    }
    log(`gh could not open the issue (${created.stderr.trim().split("\n").at(-1) || `exit ${created.status}`}): post it in the browser instead.`)
  }
  ;(dependencies.open ?? openUrl)(url)
  if (format === "json") print({ ok: true, sent: false, repository, title, url, next: "Give the person this URL: it opens GitHub's new-issue page filled in, for them to post." })
  else log(`Post it in the browser (opened): ${url}`)
}
