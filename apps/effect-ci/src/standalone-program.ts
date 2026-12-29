import { firstError } from "./failure-lines.ts";
import { createHash } from "node:crypto";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import type { TrustedEvidence } from "@effect-ci/ci/input-evidence-match";
import { nodeUnavailableExit, projectNodeHome } from "@effect-ci/ci/project-node";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import { checkFailure } from "./check-failure.ts";
import type { CheckEnd } from "./run-events.ts";
import { buildCommand, pushCommand, type IdentifiedImage } from "./host-images.ts";
import { hostSteps } from "./run-steps.ts";
import { opensToSsh, sshCommand, sshRefusal, sshShell, waitForSsh, writeSshShell, type SshRequest, type SshSays } from "./ssh.ts";
import { timedSetup } from "../../../packages/cloudflare/src/setup-times.ts";
import { approvalHoldMs } from "../../../packages/cloudflare/src/approval-hold.ts";
import { linkFollowerSource } from "../../../packages/cloudflare/src/trace-links.ts";
import { keptInstallName } from "../../../packages/cloudflare/src/source-checkout.ts";

// Outside the checkout, so it never changes a traced directory listing.
const trustedEvidencePath = "/tmp/effect-ci-trusted-evidence.json";
/** What the run's questions answered, for the check that is given them. */
const answersPath = "/tmp/effect-ci-answers.json";
// Where the run's CLI reports its own passing checks: inside `.git`, which no traced
// directory listing includes, and which a workspace snapshot carries to the host.
const hostEvidenceFile = ".git/effect-ci-host-evidence.jsonl";
/** The CLI's `CI_APPROVAL_UNAVAILABLE` exit (ExitCode.approval). */
const approvalExitCode = 4;
/** The CLI's exit code when the step it was asked for failed itself, and not what it needs. */
const { own: ownFailureExitCode, prerequisite: prerequisiteFailureExitCode } = CIInternal.checkExit;
const maxApprovals = 16;
const text = (value: unknown, limit: number) => typeof value === "string" && value.trim() !== "" ? value.slice(0, limit) : undefined;

interface WorkspaceApprovalRequest {
  readonly stepId: string;
  readonly title: string;
  readonly summary: string;
  readonly approveLabel?: string;
  readonly rejectLabel?: string;
  /** The channel of the workflow's `Slack.layer`: the host posts the question there. */
  readonly slack?: string;
  /** The request's hash (every field): the decision is bound to it. */
  readonly key: string;
}

/** A request the approver approved, and the step that asked it. */
export interface HostApproval { readonly stepId: string; readonly key: string }

/** The rerun's variables: each approved step, bound to the requests its approver saw. */
export const approvalVariables = (approved: ReadonlyArray<HostApproval>): ReadonlyArray<string> =>
  [...new Set(approved.map(({ stepId }) => stepId))].flatMap(step => [`${CIInternal.approvalEnvironmentName(step)}=true`,
    `${CIInternal.approvedRequestEnvironmentName(step)}=${approved.filter(({ stepId }) => stepId === step).map(({ key }) => key).join(",")}`]);

/** A request the rerun reported after `approved`: a new one to ask, or the end of the run. A step may ask
 * another request: its next question, or its upstream ran again and changed what it asks. The approver never saw that one,
 * so it is asked. The same request again means the CLI can't use the decision, so the run fails rather than loop. */
export const nextApproval = (approved: ReadonlyArray<HostApproval>, { stepId, key }: Pick<WorkspaceApprovalRequest, "stepId" | "key">,
  limit = maxApprovals): ReadonlyArray<HostApproval> | undefined =>
  approved.length >= limit || approved.some(entry => entry.stepId === stepId && entry.key === key) ? undefined : [...approved, { stepId, key }];

/** The request the workspace CLI reported on stderr, with its key; anything else is no request. */
export const approvalRequestOf = (error: CI.CommandError): WorkspaceApprovalRequest | undefined => {
  const output = `${error.output?.stderr ?? ""}\n${error.details ?? ""}`;
  const line = output.split("\n").reverse().find(line => line.startsWith(CIInternal.approvalRequestMarker));
  if (!line) return undefined;
  try {
    const value = JSON.parse(line.slice(CIInternal.approvalRequestMarker.length)) as Record<string, unknown>;
    const stepId = text(value.stepId, 128), title = text(value.title, 200), summary = text(value.summary, 2000) ?? "";
    // From the workspace: only a short hex hash reaches the rerun's command line.
    const key = typeof value.key === "string" && /^[a-f0-9]{8,64}$/.test(value.key) ? value.key : undefined;
    if (!stepId || !title || !key || CIInternal.approvalEnvironmentName(stepId) === "EFFECT_CI_APPROVAL_") return undefined;
    const approveLabel = text(value.approveLabel, 64), rejectLabel = text(value.rejectLabel, 64), slack = text(value.slack, 80);
    return { stepId, title, summary, ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}), ...(slack ? { slack } : {}), key };
  } catch { return undefined; }
};

/** The rollbacks to run if the answer is no, as the workspace CLI reported them. */
const undoOf = (error: CI.CommandError): ReadonlyArray<string> => {
  const line = `${error.output?.stderr ?? ""}\n${error.details ?? ""}`.split("\n").reverse().find(line => line.startsWith(CIInternal.approvalUndoMarker));
  try {
    const value = JSON.parse(line?.slice(CIInternal.approvalUndoMarker.length) ?? "[]") as unknown;
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
};

/** Cloudflare-managed image: Node.js 24 on Debian trixie slim. Nothing to build or push. */
export const managedImage = "cloudflare/debian-trixie";

export const localIsolatePeers = ["esbuild@0.28.2", "miniflare@5.20260930.0-alpha"] as const;

/** npm lists a version up to minutes before its download answers, and its CDN keeps that 404 for
 * five minutes. So an install that failed on a 404 asks for the download with a fresh query, which no
 * cached 404 answers, waits up to five minutes for it, and installs that file once it has the hash npm lists.
 * After any other failure npm's own install is tried once more. */
const installCli = (cliVersion: string) => {
  const install = "npm install --global --no-fund --no-audit --loglevel=error", download = `https://registry.npmjs.org/effect-ci/-/effect-ci-${cliVersion}.tgz`;
  return cliVersion === "latest" ? `${install} effect-ci@latest` : `${install} effect-ci@${cliVersion} || { ` +
    `if [ "$(curl -sL -o /dev/null -w '%{http_code}' "${download}")" != 404 ]; then ${install} effect-ci@${cliVersion}; else ` +
    `f="$(mktemp -d)/effect-ci.tgz"; tries=0; until curl -fsSL -o "$f" "${download}?t=$(date +%s)"; do tries=$((tries + 1)); ` +
    `[ $tries -lt 60 ] || { echo "effect-ci ${cliVersion} can't be downloaded from npm" >&2; exit 1; }; sleep 5; done; ` +
    `[ "sha512-$(node -p 'require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(process.argv[1])).digest("base64")' "$f")" = ` +
    `"$(npm view effect-ci@${cliVersion} dist.integrity --json=false)" ] || { echo "effect-ci ${cliVersion}'s download isn't the file npm lists (its hash differs)" >&2; exit 1; }; ` +
    `${install} "$f" && rm -rf "$(dirname "$f")"; fi; }`;
};

/** Replaces an installed CLI's own files with `version`'s: one download, unpacked beside it and moved in. Fails, for a
 * whole install, when there is no CLI yet or the new one has other dependencies. */
const swapCli = (version: string) => `{ d="$(npm root --global)/effect-ci" && [ -f "$d/package.json" ] && t="$(mktemp -d "$d.XXXXXX")" && ` +
  `npm pack effect-ci@${version} --silent --pack-destination "$t" >/dev/null && tar -xzf "$t/effect-ci-${version}.tgz" -C "$t" --no-same-owner && ` +
  `node -e 'const fs = require("node:fs"), { join } = require("node:path"), [from, to] = process.argv.slice(1)
const read = path => JSON.parse(fs.readFileSync(join(path, "package.json"), "utf8")), next = read(from), now = read(to)
if (next.bundleDependencies) process.exit(1)
for (const field of ["dependencies", "optionalDependencies", "bin"]) if (JSON.stringify(next[field]) !== JSON.stringify(now[field])) process.exit(1)
for (const name of fs.readdirSync(to)) if (name !== "node_modules") fs.rmSync(join(to, name), { recursive: true })
for (const name of fs.readdirSync(from)) fs.renameSync(join(from, name), join(to, name))
for (const path of Object.values(next.bin)) fs.chmodSync(join(to, path), 0o755)' "$t/package" "$d" && ` +
  `[ "$(effect-ci --version 2>/dev/null)" = '${version}' ]; r=$?; [ -z "\${t:-}" ] || rm -rf "$t"; [ $r = 0 ]; }`;

/** Ends the setup of an image no check can run in, with what it lacks in one line, before a command fails on it. */
export const imageNeeds = [
  "l=; need() { l=\"$l${l:+, }$1\"; }",
  "command -v node >/dev/null && command -v npm >/dev/null || need 'Node.js with npm'",
  "id node >/dev/null 2>&1 || need 'a user named node'",
  "command -v apt-get >/dev/null || for t in git curl python3; do command -v $t >/dev/null || need $t; done",
  "[ \"$(id -u)\" = 0 ] || [ -w /workspace ] || need 'root as its last USER'",
  "[ -z \"$l\" ] || { echo \"this image can't run checks: it lacks $l. Start its Dockerfile FROM node:24-trixie-slim and end it as root, or add what it lacks.\" >&2; exit 1; }",
].join("\n");

const cliItem = "npm install --global effect-ci@";
/** Root provisioning on each fresh image start (snapshot restores already carry
 * it). Every step is skipped when the image already has it, so a BYO Dockerfile
 * can preinstall any of them to start faster. The Effect CI runtime is the
 * published CLI at this host's version: the same `effect-ci run`. An item's name is
 * the command it runs when the machine lacks what it installs. */
const setupItems = (cliVersion: string): ReadonlyArray<readonly [item: string, ...script: ReadonlyArray<string>]> => [
  ["check the tools an image needs", "set -eu", imageNeeds],
  // The second list is what ubuntu-latest has, the slim image lacks, and many projects use (14 MB): pnpm 11
  // can't start without libatomic. An image without apt keeps what it has.
  ["apt-get install git curl python3 ...", "m=; for t in git curl python3; do command -v $t >/dev/null || m=1; done",
  "if command -v apt-get >/dev/null; then for t in jq ps ssh unzip xz zip zstd; do command -v $t >/dev/null || m=1; done; ldconfig -p | grep -q 'libatomic\\.so\\.1' || m=1; fi",
  "if [ -n \"$m\" ]; then " +
    "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "bash ca-certificates curl git python3 jq libatomic1 openssh-client procps unzip xz-utils zip zstd >/dev/null && rm -rf /var/lib/apt/lists/*; fi"],
  // No sudo: Cloudflare runs containers with no_new_privs, so sudo can never become root there.
  // A baked image's CLI is used only when it is this host's version.
  // Most releases change only the CLI's own package: that is swapped, and its ~400 MB of dependencies stay.
  [`${cliItem}${cliVersion}`, `${cliVersion === "latest" ? "command -v effect-ci >/dev/null" : `[ "$(effect-ci --version 2>/dev/null)" = '${cliVersion}' ] || ${swapCli(cliVersion)}`} || ${installCli(cliVersion)}`],
  // The CLI's optional peers for local project checks (workerd via Miniflare). A
  // project-installed CLI gets them from the project; the host's global CLI resolves
  // them as global siblings. Pinned to packages/cloudflare-dynamic-worker's versions.
  ["npm install --global miniflare", `[ -d "$(npm root --global)/miniflare" ] || npm install --global --no-fund --no-audit --loglevel=error ${localIsolatePeers.join(" ")}`],
  ["npm install --global pnpm@12.8.1", "command -v pnpm >/dev/null || npm install --global --no-fund --no-audit --loglevel=error pnpm@12.8.1"],
  // The CLI's Linux tracer: the host traces each check's reads to supersede it by inputs.
  ["ln effect-ci-trace", "t=\"$(npm root --global)/effect-ci/trace/linux-x64/effect-ci-trace\"; [ -x /usr/local/bin/effect-ci-trace ] || [ ! -x \"$t\" ] || ln -sf \"$t\" /usr/local/bin/effect-ci-trace"],
  // CI.Toolchain.node and CI.Toolchain.mise run Mise: the release Dockerfile.standalone
  // and local recipes pin, checked against its published SHA-256. Containers are linux/amd64.
  ["curl mise", "command -v mise >/dev/null || { curl -fsSL -o /tmp/mise https://github.com/jdx/mise/releases/download/v2026.9.11/mise-v2026.9.11-linux-x64 && " +
    "echo '6e39ee1ffa926a1f64814efbf1d26c3f617255e2a6ba6152e3c8a5135fa5a35f  /tmp/mise' | sha256sum -c --quiet - && " +
    "install -m 755 /tmp/mise /usr/local/bin/mise && rm /tmp/mise; }"],
  ["mkdir /workspace", "mkdir -p /workspace && chown node:node /workspace"],
  // As actions/checkout does on ubuntu-latest: git in a check trusts the checkout,
  // whoever owns it (a test's `git show` failed with "dubious ownership").
  ["git config --system safe.directory", "git config --system --get-all safe.directory | grep -qx '\\*' || git config --system --add safe.directory '*'"],
  // The installed vp hands `vp run` to each project's own vite-plus.
  ["curl https://vite.plus", "if [ ! -x /home/node/.vite-plus/bin/vp ]; then curl -fsSL -o /tmp/install-vp.sh https://vite.plus && " +
    "su node -s /bin/sh -c 'HOME=/home/node CI=1 VP_VERSION=1.6.0 VP_HOME=/home/node/.vite-plus VP_NODE_MANAGER=no VP_PM_MANAGER=no bash /tmp/install-vp.sh >/dev/null' && " +
    "rm /tmp/install-vp.sh; fi",
  "ln -sf /home/node/.vite-plus/bin/vp /usr/local/bin/vp"],
];
/** In an image, as root: which setup ran to its end there, and its CLI's version. Asking each tool instead takes 0.8 s:
 * npm and the CLI start Node.js. */
export const setupDone = "/usr/local/share/effect-ci-setup";
const setupTools = createHash("sha256").update(JSON.stringify(setupItems("any"))).digest("hex");
/** For an image's build: what its base image says was set up is looked at again. */
export const standaloneSetup = (cliVersion: string) => [...setupItems(cliVersion).flatMap(([, ...script]) => script),
  `mkdir -p "$(dirname ${setupDone})" && echo '${setupTools} ${cliVersion}' > ${setupDone}`].join("\n");
/** The same when a Container starts, saying when each item starts (`--profile`). A release needs no new image: only its CLI is set up. */
const startSetup = (cliVersion: string) => {
  const items = setupItems(cliVersion).map(([item, ...script]) => [item, script.join("\n")] as const);
  return [`s="$(cat ${setupDone} 2>/dev/null || :)"`, `[ "$s" != '${setupTools} ${cliVersion}' ] || exit 0`,
    `if [ "\${s%% *}" = ${setupTools} ]; then set -eu`, timedSetup(items.filter(([item]) => item.startsWith(cliItem))), "exit 0; fi", timedSetup(items)].join("\n");
};

export const standaloneContainerOptions = {
  image: "workspace",
  loginShell: false,
  readyCommand: "/usr/local/bin/node -e 'if(process.getuid()!==1000)process.exit(1)'",
} as const;

/** An image with Docker Engine (a workflow's CI.image Dockerfile installs it)
 * gets the daemon like ubuntu-latest: started as root after every start, since
 * snapshots keep files but not processes. `node` may use it, like the runner user. */
export const startDockerd = "[ -x /usr/sbin/dockerd ] || exit 0; /usr/bin/docker info >/dev/null 2>&1 && exit 0; " +
  "rm -f /var/run/docker.pid /var/run/docker.sock /var/run/docker/containerd/containerd.pid; " +
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin setsid /usr/sbin/dockerd --group node >/var/log/dockerd.log 2>&1 </dev/null &";

/** Each Container is its own VM. Its kernel's default heuristic overcommit refuses any one
 * mapping larger than RAM + swap, and a 4 GiB Container has ~3–4 GiB and no swap: oxlint with
 * JS plugins (Vite+ ≤ 1.9) maps 6 GiB per thread up front and panicked in oxc_allocator (#847).
 * ubuntu-latest passes it (16 GiB + 4 GiB swap). Pages are still charged when touched: a step
 * that really runs out is OOM-killed (137, the hint to give more), never refused an address. */
export const overcommitPath = "/proc/sys/vm/overcommit_memory"
export const startOvercommit = `[ "$(cat ${overcommitPath} 2>/dev/null)" = 1 ] || echo 1 2>/dev/null > ${overcommitPath} || true`

/** The self-host: the managed image (or a BYO image) provisioned at start.
 * Project commands run as `node` (uid 1000), never as the provisioning root. */
export const selfHostContainerOptions = (image: string = managedImage, cliVersion = "latest") => ({
  ...standaloneContainerOptions,
  image,
  user: "node",
  setupCommand: startSetup(cliVersion),
  startCommand: `${startOvercommit}\n${startDockerd}`,
  readyCommand: `${standaloneContainerOptions.readyCommand} && ` +
    // Without dockerd, ready. Grouped: a bare `a || for …; done; echo; exit 1` would
    // fail every image without it (the retry only passed because the container was up).
    "{ [ ! -x /usr/sbin/dockerd ] || { for i in $(seq 1 150); do docker info >/dev/null 2>&1 && exit 0; sleep 0.2; done; " +
    "echo 'Docker daemon did not start:' >&2; tail -20 /var/log/dockerd.log >&2; exit 1; }; }",
});

/** The container a run builds its CI.image in: the host's image plus Docker
 * Engine, installed as root at start (Debian's docker.io, as in the
 * docker-in-docker recipe) and started like any image with dockerd. `node`
 * runs the build; the run's credentials never reach it. */
export const imageBuilderSetup = [
  "set -eu",
  "if ! command -v dockerd >/dev/null || ! command -v git >/dev/null; then " +
    "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "ca-certificates git docker.io docker-cli docker-buildx iptables >/dev/null && rm -rf /var/lib/apt/lists/*; fi",
  "mkdir -p /workspace && chown node:node /workspace",
].join("\n");

export const imageBuilderContainerOptions = (image: string = managedImage) => ({
  ...selfHostContainerOptions(image),
  setupCommand: imageBuilderSetup,
});

/** The steps a run adds to build the CI.image it needs (host-images.ts):
 * check out the run's commit, `docker build` from it with no credentials, then
 * push with the short-lived registry credential only that step receives. */
export const imageBuildProgram = (required: IdentifiedImage) => buildAndPush(required.image, buildCommand(required), required.name);

/** `command` builds `effect-ci/<image>` from the run's checkout, given what installs its project; then the push, as `tag`. */
export function buildAndPush(image: string, command: string | ((install: string) => string), tag = image) {
  const checkout = CI.step("checkout", function* () {
    const source = yield* CI.Source;
    return yield* source.checkout();
  });
  const build = CI.step(`build ${image}`, function* () {
    const repository = yield* checkout;
    // Planned before there is a checkout to read. A step that fails there leaves the run without a plan, and then
    // each step's machine is saved whole: nothing reads those saves.
    const text = typeof command === "string" ? command : yield* CI.packageManagerOf(repository).pipe(Effect.match({
      onSuccess: manager => command(CI.lockedInstall[manager]),
      onFailure: error => `printf '%s\\n' ${shellQuote(error instanceof Error ? error.message : String(error))} >&2; exit 1` }));
    return yield* repository.exec(text, { [CIInternal.uncached]: true });
  });
  const push = CI.step(`push ${image}`, function* () {
    const repository = yield* build;
    return yield* repository.exec(pushCommand(image, tag), { [CIInternal.uncached]: true });
  });
  return CI.workflow(`build ${image}`, () => push);
}

/** Marks the command that runs one planned check in its own Container. The host
 * supersedes that command, by inputs, on the run's branch; nothing else it runs. */
export const checkRunMarker = "EFFECT_CI_HOST_CHECK=1";
export const isCheckRun = (_stepId: string, command: string) => command.includes(checkRunMarker);
/** Containers a run's checks use at once, unless the host is configured otherwise:
 * GitHub Free's concurrent-job limit, as for runs. */
export const defaultRunContainers = 20;
// Inside `.git`, like the evidence file: never part of a traced listing.
const planFile = ".git/effect-ci-plan.json";
const answerFile = ".git/effect-ci-answer.json";

/** One check the host forks: a project action, with the checks it must wait for. */
export interface PlannedCheck {
  /** What `effect-ci run <target>` selects: the step's export name, or its id (`--step`) when it has none. */
  readonly target: string;
  /** `target` is an id. */
  readonly byId?: true;
  /** It and all it `needs` are as ci.ts made them: the CLI runs them without running the workflow's own code. */
  readonly loaded?: true;
  /** Its id in the project's workflow. */
  readonly id?: string;
  /** The host's step: the action's id, renamed only when it clashes with the host's own steps. */
  readonly stepId: string;
  /** Checks that run before this one: the project ordered them (`after`). */
  readonly after: ReadonlyArray<string>;
  /** Other checks wait for it, or may be asked for once another one failed. What it asks approval for is also what they do, which its own inputs don't tell. */
  readonly followed?: true;
  /** When it fails, the workflow may go on: asked again, with what failed (packages/ci plan-checks.ts). */
  readonly recovers?: "own" | "any";
  /** The workflow goes on then, and fails all the same (`Effect.tapError`). */
  readonly fails?: true;
  /** One of its steps asks which checks failed, and how (`CI.env("EFFECT_CI_FAILURE")`). */
  readonly failure?: true;
  /** When it fails, the workflow looks at why, which a host can't tell it: nothing goes on. */
  readonly looks?: true;
  /** Steps only its Container runs, and the workflow asks for: it fails with them (`--needs`). */
  readonly needs?: ReadonlyArray<string>;
  /** It asks for an approval, or waits for a check that does, maybe through others. */
  readonly approval?: true;
  /** It waits for a check that is given a secret, maybe through others: that one may have shipped what this one looks at. */
  readonly afterSecrets?: true;
  /** The one question it asks, prerequisites included, when a run surely asks this very one: the plan guessed nothing before it. */
  readonly question?: Pick<WorkspaceApprovalRequest, "stepId" | "key">;
  /** One of its steps runs only on some events (`CI.when`). */
  readonly conditional?: true;
  /** A command it runs can't run under a tracer (`trace: false`), so the host runs it untraced. */
  readonly untraced?: true;
  /** It runs a `CI.always` step, prerequisites included: no earlier pass stands in for it. */
  readonly always?: true;
  /** It is a step the workflow asks something every time, and what it returns is an input of the checks that `ask` it. */
  readonly answers?: true;
  /** Those it is given, by step id. */
  readonly asks?: ReadonlyArray<string>;
  /** What they answered, as JSON. Without it the check always runs, and asks for itself. */
  readonly given?: Readonly<Record<string, string>>;
  /** Which of its steps makes it always run, for people. */
  readonly why?: string;
  /** A step it needs always runs: what a script of it did with another answer never counts here. */
  readonly noReceipts?: true;
  /** The secrets its steps declare, prerequisites included: the host grants its `effect-ci run`
   * these and no others, and nothing else in its Container any. */
  readonly secrets: ReadonlyArray<string>;
  /** The largest size any of its steps is asked for with (`CI.container`), prerequisites included: its Container's. */
  readonly container?: CI.ContainerSize;
  /** What it does, by hash, when a check that starts with it may use the files it wrote (`keptWork`). */
  readonly work?: string;
  /** The check it starts with, as a run that has it as a check of its own gives it. Its files may be brought instead of made again. */
  readonly brings?: PlannedCheck;
}

/** What a check's command says about it, for the branch's records (branch-supersede.ts). */
type CheckMarks = Partial<Pick<PlannedCheck, "stepId" | "untraced" | "always" | "byId" | "loaded" | "followed" | "needs" | "approval" | "afterSecrets" | "answers" | "asks" | "given" | "why" | "noReceipts" | "work" | "brings">> & {
  /** The run's checks that failed: the workflow may ask for a step without an export only then. */
  readonly failed?: ReadonlyArray<CIInternal.FailedCheck>;
  /** What `EFFECT_CI_FAILURE` says, for a check that asks. */
  readonly failures?: RunFailure;
  /** The checks that wait for it, maybe through others; undefined when what comes next can change. */
  readonly later?: ReadonlyArray<PlannedCheck> | undefined;
};

/** What failed in a run, for the step that does something about it. */
export interface RunFailure { readonly run?: string; readonly checks: ReadonlyArray<{ readonly check: string; readonly error: string; readonly lines: ReadonlyArray<string> }> }

interface PlanNodeShape {
  readonly id: string;
  readonly failure?: boolean;
  readonly target?: unknown;
  readonly inline?: boolean;
  readonly loaded?: boolean;
  readonly always?: boolean;
  readonly rollbackFor?: string;
  readonly condition?: CI.Condition;
  readonly unused?: boolean;
  readonly kind?: string;
  readonly approvals?: ReadonlyArray<Pick<CI.PlanApproval, "key" | "guessed">>;
  readonly unsure?: boolean;
  readonly sets?: string;
  readonly commands?: ReadonlyArray<{ readonly trace?: false }>;
  readonly dependencies?: ReadonlyArray<string>;
  readonly artifacts?: ReadonlyArray<unknown>;
  /** The secrets its body declares (CI.secret, CI.env), by name. */
  readonly secrets?: ReadonlyArray<string>;
  readonly container?: { readonly memory?: unknown };
}

/** The largest Container `ids` ask for: one runs them all. A malformed size asks for none. */
const largestContainer = (nodes: ReadonlyMap<string, PlanNodeShape>, ids: Iterable<string>): CI.ContainerSize | undefined => {
  let largest: number | undefined;
  for (const id of ids) {
    const memory = nodes.get(id)?.container?.memory;
    const mib = (() => { try { return CIInternal.memoryMib(memory as CI.ContainerSize["memory"]); } catch { return undefined; } })();
    if (mib !== undefined && (largest === undefined || mib > largest)) largest = mib;
  }
  return largest === undefined ? undefined : { memory: `${largest / 1024} GiB` };
};

const secretName = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The secrets `ids` declare, sorted: what a command running them is granted, and nothing more. */
const declaredSecrets = (nodes: ReadonlyMap<string, PlanNodeShape>, ids: Iterable<string>): ReadonlyArray<string> =>
  [...new Set([...ids].flatMap(id => (nodes.get(id)?.secrets ?? []).filter(name => typeof name === "string" && secretName.test(name))))].sort();

/** This run's event skips the step (`CI.when`), or everything that uses it: it needs no secret. */
const isSkipped = (node: PlanNodeShape | undefined, event?: CI.Event) => !!event && !!node?.condition && !CIInternal.matchesCondition(node.condition, event);
/** Every secret the steps of a planned workflow declare: what the host grants a run of the whole workflow. */
export const planSecrets = (planned: unknown, event?: CI.Event): ReadonlyArray<string> => {
  const nodes = (planned as { readonly plan?: { readonly plan?: { readonly nodes?: unknown } } } | undefined)?.plan?.plan?.nodes;
  if (!Array.isArray(nodes)) return [];
  const byId = new Map((nodes as ReadonlyArray<PlanNodeShape>).filter(node => typeof node?.id === "string").map(node => [node.id, node] as const));
  return declaredSecrets(byId, [...byId.keys()].filter(id => !isSkipped(byId.get(id), event)));
};

/** Deletes what was installed, never what the project committed under a node_modules: fixtures, or a package of its own.
 * Yarn's note of what it built goes too: with it, Yarn doesn't build a deleted package again. */
const dropInstalled = "git clean -ffdxq -- ':(glob)**/node_modules/**' ':(glob)**/.yarn/install-state.gz'";

/** Runs an install traced, scripts and all: a script may write anything, so every check depends on what the
 * package manager and each script read (@effect-ci/cloudflare's `InstallTrace`). Nothing here lists what a package
 * manager reads: the trace does. */
const traceInstall = [
  // An install that finds the tree up to date runs no script: what an earlier one here read still counts.
  "t=/workspace/.effect-ci-install; h=; rm -f $t.json; mkdir -p $t",
  // Git reads HEAD whenever it looks for the repository (`git config`, as husky runs it), and a detached HEAD
  // is the commit. On a branch, only a script that asks for the commit reads the branch.
  "b=refs/heads/effect-ci-install",
  "if git rev-parse -q --verify HEAD >/dev/null 2>&1 && ! git symbolic-ref -q HEAD >/dev/null; then",
  "  git update-ref $b HEAD && git symbolic-ref HEAD $b; h=1",
  "  trap 'git update-ref --no-deref HEAD \"$(git rev-parse HEAD)\" && git update-ref -d '$b EXIT",
  "fi",
  "traced() {",
  "  o=$(mktemp -d $t/run-XXXXXX) || return 1",
  "  pwd > $o/cwd; [ -z \"${h:-}\" ] || : > $o/branch",
  // Only Linux, where a host's installs run, can end all an install left.
  "  e=; [ ! -d /proc/self ] || e=--end-leftovers",
  // Whether it starts here is known first, so a tracer that is gone afterwards was ended by the install.
  "  if [ -x /usr/local/bin/effect-ci-trace ] && EFFECT_CI_TRACED=1 /usr/local/bin/effect-ci-trace $e $o/probe /bin/sh -c : >/dev/null 2>&1; then",
  "    EFFECT_CI_TRACED=1 EFFECT_CI_INSTALL=$o /usr/local/bin/effect-ci-trace $e $o/trace.json /bin/sh -c \"$1\"; c=$?",
  `    if [ $c -eq 0 ] || [ $c -eq ${nodeUnavailableExit} ]; then`,
  // On Linux the tracer ended everything it left. Elsewhere that may still write, and its trace is over.
  "      [ -d /proc/self ] || ! ps -Ewwax -o command= | grep -F \"EFFECT_CI_INSTALL=$o\" | grep -qv 'grep -F' || touch $o/running",
  "      return $c",
  "    fi",
  // The tracer was killed, or couldn't end all the install left: that could change the next try's record.
  "    if [ $c -ge 127 ]; then echo \"the install ended with $c while it was traced: not run again, as something it started may still run\" >&2; return $c; fi",
  // It failed, or can't run under a tracer (a script starts its own): as the project runs it.
  "    rm -f $o/trace.json; echo 'the install failed while it was traced: running it again without the tracer' >&2",
  // From nothing: pnpm keeps a package file it finds here, also one the failed try only half copied, and then passes.
  `    ${dropInstalled} || :`,
  "  fi",
  // Nothing it left may live on beside the check, whose record of what it read it could change.
  "  if [ -d /proc/self ] && [ -x /usr/local/bin/effect-ci-trace ] && /usr/local/bin/effect-ci-trace --untraced /bin/sh -c : 2>/dev/null; then",
  "    /usr/local/bin/effect-ci-trace --untraced /bin/sh -c \"$1\"",
  "  else /bin/sh -c \"$1\"; fi",
  "}",
].join("\n");

const describeInstall = ["cat > $t/describe.mjs <<'DESCRIBE_END'",
  `import fs from "node:fs"; import path from "node:path"; import { execFileSync } from "node:child_process"
const [folder, out] = process.argv.slice(2), read = file => { try { return fs.readFileSync(file, "utf8") } catch { return undefined } }
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
// A workspace package linked into node_modules is the package. One path stands for all else in a node_modules folder.
${linkFollowerSource}
const own = file => file === root || file.startsWith(root + "/")
// Every path as the real one it led to, and each link on the way.
const led = (list, follow) => { const links = [], real = []
  for (const file of list) if (/^\\/(proc|sys|dev)(\\/|$)/.test(file)) continue; else { const at = follow(file); real.push(...at.paths); links.push(...at.through) }
  return { real, links } }
const inside = list => [...new Set(list.filter(own).map(file => file.replace(/^(.*?\\/node_modules\\/).+/, "$1.installed")))]
let untraced = read(folder + "/untraced")?.trim()
const scripts = [], links = {}
for (const name of fs.readdirSync(folder)) if (name.startsWith("run-")) {
  const text = read(folder + "/" + name + "/trace.json"), trace = text && JSON.parse(text)
  if (fs.existsSync(folder + "/" + name + "/running")) untraced ??= "an install script left a process running"
  if (!trace || trace.incomplete) { untraced ??= "the install couldn't be traced"; continue }
  let reads, readDirs, writes
  try { [reads, readDirs, writes] = [trace.reads, trace.readDirs, trace.writes].map((list, index) => led(list, index < 2 ? linkFollower(fs, trace) : linkFollower(fs))) } catch (error) { untraced ??= "where the links the install read through lead isn't known"; continue }
  const moved = movedFolders(trace, linkFollower(fs, trace))
  scripts.push({ cwd: read(folder + "/" + name + "/cwd").trim(), reads: inside([...reads.real, ...reads.links, ...readDirs.links, ...writes.links]), readDirs: inside([...readDirs.real, ...moved]), writes: inside(writes.real),
    ...(fs.existsSync(folder + "/" + name + "/branch") ? { branch: true } : {}) })
}
if (!scripts.length) untraced ??= "the install couldn't be traced"
const link = file => { try {
  if (!fs.lstatSync(file).isSymbolicLink()) return
  const real = path.relative(root, fs.realpathSync(file))
  if (real && !real.startsWith("..") && !real.split("/").includes("node_modules")) links[path.relative(root, file)] = real
} catch {} }
for (const entry of execFileSync("git", ["-C", root, "ls-files", "--others", "--directory", "-z"], { encoding: "utf8", maxBuffer: 2 ** 28 }).split("\\0")) if (/(^|\\/)node_modules\\/$/.test(entry))
  for (const name of fs.readdirSync(path.join(root, entry))) {
    const file = path.join(root, entry, name)
    if (name.startsWith("@") && fs.statSync(file).isDirectory()) for (const inner of fs.readdirSync(file)) link(path.join(file, inner))
    else link(file)
  }
fs.writeFileSync(out, JSON.stringify({ ...(untraced ? { untraced } : {}), scripts, links }) + "\\n")`,
  "DESCRIBE_END",
  // Without a description, no check counts for another commit.
  `"$own" $t/describe.mjs $t $t.json >&2 || echo '{"untraced":"what the install did isn'\\''t known","scripts":[],"links":{}}' > $t.json`].join("\n");

/** Which Node.js the dependencies in this Container were installed on. */
export const installedNode = "/workspace/.effect-ci-installed-node";
/** The CLI's own file that puts the project's Node.js in `projectNodeHome` (@effect-ci/ci's project-node-main.ts). */
export const findProjectNode = `p="$(dirname "$(readlink -f "$(command -v effect-ci)")")/project-node-main.js"`;
export const useProjectNode = `if [ -d ${projectNodeHome}/current ]; then PATH="${projectNodeHome}/current/bin:$PATH"; export PATH; fi`;

/** From here on, `node` is the one the project names. What it reads for that counts as read by the install. Dependencies
 * already here that another Node.js installed go: their native addons may not load in this one. */
const chooseNode = (folder: string) => [
  "own=$(command -v node)", findProjectNode, "if [ -f \"$p\" ]; then",
  `  traced "node '$p' '$(git rev-parse --show-toplevel)' '$PWD/${folder}' ${projectNodeHome}" >&2 || exit $?`,
  `  v=$("$own" --version); ${useProjectNode}`,
  `  if [ "$(node --version)" != "$(cat ${installedNode} 2>/dev/null || echo $v)" ]; then ${dropInstalled}; fi`,
  `  node --version > ${installedNode}`,
  "else echo \"node: $(node --version), the host's: this effect-ci can't choose another\" >&2; fi",
].join("\n");

/** For a project with nothing to install: `projectInstall` still gives it the Node.js it names. */
const noInstall = ":";

/** The install of the check's image that its checkout kept, as nothing it read has changed (@effect-ci/cloudflare's image-install.ts). */
const keptInstall = `/workspace/${keptInstallName}`;

/** An install starts with the same variables in an image's build and in a check, so none has to be compared: PATH, HOME, the
 * constant list, the certificate of the host's proxy and the build's one setting. It doesn't know which run it is for: a
 * script that asks gets no answer (steps have `CI.env`). */
const installVariables = [
  "k=${EFFECT_CI_DEPENDENCY_KEY:-} d=${EFFECT_CI_DEPENDENCY_REASON:-}",
  "for n in $(env | sed -nE 's/^([A-Za-z_][A-Za-z0-9_]*)=.*/\\1/p'); do case $n in",
  "  k|d|n|_|PATH|HOME|PWD|OLDPWD|SHLVL|NODE_EXTRA_CA_CERTS|npm_config_side_effects_cache|pnpm_config_side_effects_cache) ;; *) unset \"$n\" ;; esac; done",
  `export ${Object.entries(CIInternal.constantEnvironment).map(([name, value]) => `${name}=${value}`).join(" ")}`,
  // The user's own, as for its steps: a host's commands may start with another.
  "[ ! -w /home/node ] || export HOME=/home/node",
].join("\n");

/** The install that is done here, and its folder. The CLI skips the same one, and deletes this before any command it runs. */
const installedMark = `/workspace/${CIInternal.hostInstallName}`;
const markInstalled = (install: string) => `printf '%s\\n' ${shellQuote(install)} "$PWD" $(ls -d node_modules 2>/dev/null) > ${installedMark}`;

/** `install`, unless the checkout kept the one its image holds: then that install's record is the check's. */
export const projectInstall = (install: string, folder = ".") => ["# effect-ci install", "(",
  // Outside the host's Linux workspace (a local run) it is the install alone.
  `[ -d /workspace ] && command -v sha256sum >/dev/null || { ${install}; exit $?; }`,
  installVariables,
  `rm -f ${installedMark}`,
  traceInstall,
  // Bun's own reads escape the tracer.
  ...(install.startsWith("bun ") ? ["echo \"what the project's install reads isn't known: Bun's can't be traced\" > $t/untraced"] : []),
  "describe() {", describeInstall, "}",
  "r=",
  // The files that name the Node.js version are among those the image's install read, and none of them changed: it is the image's.
  `if [ -f ${keptInstall} ]; then`,
  `  [ "$(cat ${keptInstall})" = ${shellQuote(install)} ] || r="its image has another install"`,
  "  if [ -z \"$r\" ]; then",
  `    cp ${keptInstall}.json $t.json; ${markInstalled(install)}; echo "dependencies: from the project's image, no install" >&2; exit 0`,
  "  fi",
  `  git clean -ffdxq --exclude=/.effect-ci; xargs -0 rm -rf -- < ${keptInstall}.outside; rm -f ${keptInstall}`,
  "fi",
  chooseNode(folder),
  `r="\${r:-$(cat ${keptInstall}.why 2>/dev/null || :)}"`,
  // An image's install is taken once, by a Container's first checkout.
  `[ -z "$k" ] || { d="the install in the project's image was used by an earlier checkout here"; [ ! -e ${CIInternal.otherImageFile} ] || d="the project's image didn't start"; d="\${r:-$d}"; }`,
  ...(install === noInstall ? [] : ["echo \"dependencies: installing here: \${d:-this run has no project image}\" >&2"]),
  "s=$(date +%s%3N)",
  `traced '${install.replaceAll("'", "'\\''")}' || exit $?`,
  "describe",
  markInstalled(install),
  ...(install === noInstall ? [] : ["echo \"installed in $(( $(date +%s%3N) - s )) ms\" >&2"]),
  ")"].join("\n");

/** Whether the repository's lockfile has the project in `folder` (exit 0). If it doesn't, the root's install did nothing for the
 * project: its check would find the root's version of a dependency, or none. When it can't tell (Yarn 1), it says no.
 * Only where a lockfile names its workspace's folders: a dependency can have a folder's name. */
const listed = (manager: keyof typeof CI.lockedInstall, folder: string) => `node -e ${shellQuote(`const fs = require("node:fs"), folder = ${JSON.stringify(folder)}
const lines = file => { try { return fs.readFileSync(file, "utf8").split(/\\r?\\n/) } catch { return [] } }
const under = (file, section, top, keys) => { let inside = false; return lines(file).some(line => { if (top.test(line)) inside = line.startsWith(section); return inside && keys.some(key => line.startsWith(key + ":")) }) }
const found = { npm: () => { const [file] = ["npm-shrinkwrap.json", "package-lock.json"].filter(fs.existsSync); return !!file && Object.hasOwn(JSON.parse(fs.readFileSync(file, "utf8")).packages ?? {}, folder) },
  pnpm: () => under("pnpm-lock.yaml", "importers:", /^\\S/, ["", "\\x27", "\\""].map(quote => "  " + quote + folder + quote)),
  yarn: () => lines("yarn.lock").some(line => line.includes("@workspace:" + folder + "\\"")),
  bun: () => under("bun.lock", "  \\"workspaces\\":", /^ {0,2}\\S/, ["    \\"" + folder + "\\""]) }
process.exit(found.${manager}() ? 0 : 1)`)}`;

export { hostSteps };
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const targetName = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/;

/** Runs in the project's Container after install (`R` is the CLI, `GOALS` and `FLAGS`
 * the run's): the project's plan (`effect-ci plan --format=json`). */
export const planScript = `import { exec } from "node:child_process"
import { createHash } from "node:crypto"
exec(process.env.R + " plan " + process.env.GOALS + " " + process.env.FLAGS + " --format=json", { maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => {
  let plan
  try { plan = JSON.parse(stdout) } catch {}
  const text = JSON.stringify({ plan })
  process.stdout.write(text)
  // Its record names what it answered: a kept plan is used only for the very answer it is (kept-plan.ts).
  console.error("planned " + createHash("sha256").update(text).digest("hex"))
})`;

/** What to run next, each in a Container of its own: the steps the project's workflow asks for itself, found by
 * running its code (packages/ci plan-checks.ts), given the checks that failed. Undefined when there is no plan
 * (`planFailure`), or a check can't run by itself: the workflow makes that step while it runs, so it may hold what an
 * earlier step returned. A check runs by the export of that very step (PlanNode.target), else by its id:
 * never by an exported workflow that ends in it, which may skip it, or let it fail. */
export const plannedChecks = (planned: unknown, event?: CI.Event): ReadonlyArray<PlannedCheck> | undefined => {
  const split = splitPlan(planned, event);
  return split && "checks" in split ? split.checks : undefined;
};
/** The checks, whether the workflow passes once they do, and every step it asks for. */
export interface NextChecks { readonly checks: ReadonlyArray<PlannedCheck>; readonly passes: boolean; readonly asked: ReadonlyArray<string> }
/** A workflow whose next step a host can't know ahead: it runs whole, in one Container. `made`: the steps it makes as it runs. */
interface Whole { readonly made: ReadonlyArray<string>; readonly varies: boolean }
export const splitPlan = (planned: unknown, event?: CI.Event): NextChecks | Whole | undefined => {
  const plan = (planned as { readonly plan?: { readonly plan?: { readonly nodes?: unknown; readonly next?: CIInternal.PlanChecks } } } | undefined)?.plan?.plan;
  if (planFailure(planned) !== undefined || !Array.isArray(plan?.nodes) || !Array.isArray(plan.next?.checks)) return undefined;
  const byId = new Map((plan.nodes as ReadonlyArray<PlanNodeShape>).map(node => [node.id, node] as const)), { checks: next, passes, asked } = plan.next;
  const targetOf = (id: string) => { const target = byId.get(id)?.target; return typeof target === "string" && target.split(" ").every(name => targetName.test(name)) ? target : undefined; };
  const made = next.filter(({ id }) => !targetOf(id) && byId.get(id)?.inline === true).map(({ id }) => id);
  // A value only a run knows may decide what comes after it (`if (changed) yield* approve`), so only a run asks for that.
  const unsure = [...byId.values()].some(node => node.unsure && !node.rollbackFor && !isSkipped(node, event));
  const varies = plan.next!.varies === true;
  // What a step sets, only its own Container sees: the code that decides by it runs elsewhere.
  const sets = [...byId.values()].some(node => node.sets && !node.rollbackFor && !isSkipped(node, event));
  if (varies || made.length || unsure || sets || (!next.length && !asked.length)) return { made, varies };
  const questionOf = (runs: ReadonlyArray<string>) => {
    const [only, ...more] = runs.flatMap(node => (byId.get(node)?.approvals ?? []).map(({ key, guessed }) => ({ stepId: node, key, guessed })));
    return only && !more.length && !only.guessed ? { question: { stepId: only.stepId, key: only.key } } : {};
  };
  /** What makes it run every time, besides what it `asks`. */
  const alwaysIn = (id: string, runs: ReadonlyArray<string>, asks: ReadonlyArray<string> = []): Partial<PlannedCheck> => {
    const always = runs.filter(node => byId.get(node)?.always), other = always.find(node => node !== id && !asks.includes(node));
    return { ...(always.some(node => node !== id) ? { noReceipts: true as const } : {}), ...(always.some(node => !asks.includes(node)) ? { always: true as const } : {}),
      ...(other && !byId.get(id)?.always ? { why: usesAlways(other, byId.get(other)?.commands?.length ? CIInternal.askedByCommand : undefined) } : {}) };
  };
  /** The commands `id` and all it uses run, by hash. Only when those say all it depends on that its trace doesn't: ci.ts made each as it
   * loaded, once, and none asks a person or always runs. */
  const keptWork = (id: string, runs: ReadonlyArray<string>): { readonly work?: string } => {
    const nodes = runs.map(each => byId.get(each));
    if ([...byId.values()].some(({ rollbackFor }) => rollbackFor && runs.includes(rollbackFor))) return {};
    return nodes.some(node => node?.commands?.length) && nodes.every(node => node && (targetOf(node.id) || node.loaded) && !node.inline && !node.always && !node.unsure && !node.sets && !node.condition &&
      !node.approvals?.length && !node.artifacts?.length && !node.rollbackFor && !node.commands?.some(({ trace }) => trace === false))
      ? { work: createHash("sha256").update(JSON.stringify([id, [...runs].sort().map(each => [each, byId.get(each)!.commands])])).digest("hex") } : {};
  };
  const used = (id: string, all = new Set([id])): ReadonlyArray<string> => {
    for (const other of byId.get(id)?.dependencies ?? []) if (!all.has(other)) { all.add(other); used(other, all); }
    return [...all];
  };
  /** `runs`, and what undoes them in the same Container when it fails. */
  const withUndo = (runs: ReadonlyArray<string>) => [...runs, ...[...byId.values()].filter(({ rollbackFor }) => rollbackFor && runs.includes(rollbackFor)).flatMap(({ id }) => used(id))];
  const checkOf = ({ id, after, runs, recovers, fails, looks, needs, answers, asks, opens }: CIInternal.PlanChecks["checks"][number]): PlannedCheck => ({
    // By its id, the CLI finds what it needs in the workflow too.
    target: needs ? id : targetOf(id) ?? id, ...(targetOf(id) && !needs ? {} : { byId: true as const, ...([id, ...needs ?? []].every(each => targetOf(each) || byId.get(each)?.loaded) ? { loaded: true as const } : {}) }), id, stepId: hostStep(id), after: after.map(hostStep), ...questionOf(runs), ...(recovers ? { recovers } : {}), ...(fails ? { fails } : {}), ...(runs.some((node: string) => byId.get(node)?.failure) ? { failure: true as const } : {}), ...(looks ? { looks } : {}), ...(needs ? { needs } : {}),
    // Its whole run (prerequisites included) is one traced process on the host, and fspy can't
    // trace inside a trace: one `trace: false` command makes the check untraced.
    ...(runs.some((node: string) => byId.get(node)?.commands?.some(command => command?.trace === false)) ? { untraced: true as const } : {}),
    ...(runs.some((node: string) => byId.get(node)?.condition) ? { conditional: true as const } : {}),
    ...(answers ? { answers } : {}), ...(asks ? { asks } : {}), ...alwaysIn(id, runs, asks), secrets: declaredSecrets(byId, runs),
    ...(largestContainer(byId, withUndo(runs)) ? { container: largestContainer(byId, withUndo(runs))! } : {}),
    ...(!needs && !asks ? keptWork(id, runs) : {}), ...(opens && keptWork(opens, used(opens)).work ? { brings: checkOf({ id: opens, after: [], runs: used(opens) }) } : {}) });
  const checks = next.map(checkOf);
  const asking = new Set(next.filter(({ runs }) => runs.some((node: string) => byId.get(node)?.approvals?.length || byId.get(node)?.kind === "approval")).map(({ id }) => hostStep(id)));
  for (let count = -1; count !== asking.size;) { count = asking.size; for (const check of checks) if (check.after.some(id => asking.has(id))) asking.add(check.stepId); }
  const shipped = new Set<string>();
  for (let count = -1; count !== shipped.size;) { count = shipped.size; for (const check of checks) if (check.after.some(id => shipped.has(id) || checks.some(({ stepId, secrets }) => stepId === id && secrets.length))) shipped.add(check.stepId); }
  return { passes, asked: asked.map(hostStep), checks: checks.map(check => ({ ...check, ...(checks.some(other => other.after.includes(check.stepId) || (other !== check && other.recovers)) ? { followed: true as const } : {}), ...(asking.has(check.stepId) ? { approval: true as const } : {}), ...(shipped.has(check.stepId) ? { afterSecrets: true as const } : {}) })) };
};
/** Why a check that uses step `id` always runs. `no`: why nothing compares its answer. */
const usesAlways = (id: string, no?: string) => `"${id}" ${no ?? "always runs"}`;
/** The host's step for one of the project's: renamed only when it clashes with the host's own. */
const hostStep = (id: string) => hostSteps.has(id) ? `${id} (check)` : id;

const named = (refs: ReadonlyArray<string>) => refs.map(ref => ref.replace(/^refs\/(heads|tags)\//, "")).join(" or ");
/** What this event lacks for a gated step to run, for people: `on main`. */
const gateText = (condition: CI.Condition, event?: CI.Event): string => {
  switch (condition._tag) {
    case "event": return `on ${condition.oneOf.join(" or ")}`;
    case "ref": return `on ${named(condition.oneOf)}`;
    case "all": return condition.conditions.filter(inner => !event || !CIInternal.matchesCondition(inner, event))
      .map(inner => inner._tag === "any" ? `(${gateText(inner, event)})` : gateText(inner, event)).join(" and ");
    case "any": return condition.conditions.map(inner => inner._tag === "all" ? `(${gateText(inner)})` : gateText(inner)).join(" or ");
    case "not": return `when not ${condition.condition._tag === "any" || condition.condition._tag === "all" ? `(${gateText(condition.condition)})` : gateText(condition.condition)}`;
  }
};
/** A line for each step this run's event skips (`CI.when`), so a deploy that didn't run never looks like one that did. */
export const skippedSteps = (planned: unknown, event?: CI.Event): ReadonlyArray<string> => {
  const nodes = (planned as { readonly plan?: { readonly plan?: { readonly nodes?: ReadonlyArray<PlanNodeShape> } } } | undefined)?.plan?.plan?.nodes;
  if (!event || planFailure(planned) !== undefined) return [];
  return nodes!.flatMap(({ id, condition, unused }) => condition && !unused && !CIInternal.matchesCondition(condition, event) ? [`${id}: skipped, only ${gateText(condition, event)}`] : []);
};

/** The run ended because its plan asks for a CI.image. The message only says so: the host acts on `askImage`. */
export class PlanImageRequired extends Data.TaggedError("PlanImageRequired")<{ readonly message: string }> {}
/** A plan's request for another image, and the checks that passed before it: they needn't run again there.
 * `replaced` are those left to a commit that landed later, and that commit: nothing after them runs. */
export interface ImageAsk { readonly message: string; readonly checked: ReadonlyArray<string>; readonly replaced: Replaced }
/** Checks a run left to a commit that landed later and passed them first, each with that commit. */
export type Replaced = Readonly<Record<string, string>>
/** The commit that replaced `stepId`. A step may be called `constructor`, which every object has. */
export const replacedCommit = (replaced: Replaced | undefined, stepId: string): string | undefined =>
  replaced && Object.hasOwn(replaced, stepId) ? replaced[stepId] : undefined;
const planError = (planned: unknown) =>
  (planned as { readonly plan?: { readonly error?: { readonly message?: unknown } } } | undefined)?.plan?.error?.message;
/** Why a project has no plan, or undefined when it has one. A workflow that throws partway still lists the steps it
 * reached: those are no plan, or a run would pass without the ones after them (proofs ffc8599: a deploy that never ran). */
export const planFailure = (planned: unknown): string | undefined => {
  const plan = (planned as { readonly plan?: { readonly ok?: unknown; readonly error?: { readonly message?: unknown; readonly code?: unknown }; readonly plan?: { readonly nodes?: unknown } } } | undefined)?.plan;
  if (!plan) return "it gave no answer";
  if (plan.ok === false || plan.error !== undefined) return [plan.error?.message, plan.error?.code].find(text => typeof text === "string" && text !== "") as string | undefined ?? "it gave no reason";
  return Array.isArray(plan.plan?.nodes) ? undefined : "its answer lists no steps";
};
/** A merge queue run with no check: landing its commit would land something nobody checked. */
export const nothingChecked = (planned: unknown, event?: CI.Event): PlanFailed | undefined => {
  const nodes = (planned as { readonly plan?: { readonly plan?: { readonly nodes?: ReadonlyArray<PlanNodeShape> } } } | undefined)?.plan?.plan?.nodes;
  if (event?._tag !== "MergeQueue" || !nodes || nodes.some(({ rollbackFor, condition }) => !rollbackFor && (!condition || CIInternal.matchesCondition(condition, event)))) return undefined;
  return new PlanFailed({ message: ["nothing was checked, so nothing lands: ci.ts runs no step in the merge queue. Add your checks there: CI.on([\"Push\", \"MergeQueue\"], checks)",
    ...skippedSteps(planned, event)].join("\n") });
};
/** What the workflow's own code decides by why a check failed, which only that check's Container knew. */
const looksAt = (ids: ReadonlyArray<string>) => `ci.ts looks at why ${quoted(ids)} failed, and a host only knows that ${ids.length > 1 ? "they" : "it"} did: nothing that comes next ran. ` +
  "Look at it inside a step, or go on without looking: Effect.catch(() => …)";
const quoted = (names: ReadonlyArray<string>) => names.map(name => `"${name}"`).join(", ").replace(/, ([^,]*)$/, " and $1");
/** Another version made the plan: running it whole would be a guess. */
export const unreadablePlan = (planned: unknown, event?: CI.Event): PlanFailed | undefined => splitPlan(planned, event) ? undefined
  : new PlanFailed({ message: "no check ran: this host can't read the workflow's plan. Update the host: ci setup" });
/** A workflow that runs whole does so in one Container, started before ci.ts was read: a size in it would be ignored. */
export const sizeLost = (planned: unknown, event?: CI.Event, defaultMib = 4096): PlanFailed | undefined => {
  const nodes = (planned as { readonly plan?: { readonly plan?: { readonly nodes?: ReadonlyArray<PlanNodeShape> } } } | undefined)?.plan?.plan?.nodes ?? [];
  const byId = new Map(nodes.map(node => [node.id, node])), sizeOf = (id: string) => largestContainer(byId, [id])?.memory;
  const lost = nodes.filter(node => !isSkipped(node, event) && !(node.rollbackFor && isSkipped(byId.get(node.rollbackFor), event))).map(({ id }) => id).find(id => { const size = sizeOf(id); return size !== undefined && CIInternal.memoryMib(size) > defaultMib; });
  return lost === undefined ? undefined : new PlanFailed({ message: `no check ran: step ${lost} asks for ${sizeOf(lost)!}, but this workflow's steps can't run as checks of their own, so all of it would run in one Container with ${defaultMib / 1024} GiB. ` +
    "That happens when ci.ts has code around a step that only a run can answer. Move that code into a step, or leave CI.container out" });
};
/** The project can't be planned: nothing of it ran, so nothing of it passed. */
export class PlanFailed extends Data.TaggedError("PlanFailed")<{ readonly message: string }> {}
const planFailed = (why: string, versions?: CliVersions) => new PlanFailed({ message: `ci.ts couldn't be planned, so no check ran: ${why}${versions ? `\n${versionsText(versions)}` : ""}` });
/** The effect-ci that plans and runs here, and the one the project's commit installs. */
export interface CliVersions { readonly host: string; readonly project: string }
const versionsText = ({ host, project }: CliVersions) => `This host runs effect-ci ${host}; the project installs ${project}.`;
/** The effect-ci a commit installs: its lockfile's, or an exact version in its package.json. Undefined when it isn't clear. */
export const projectCliVersion = (packageJson: string, lockfile = ""): string | undefined => {
  const manifest = JSON.parse(packageJson) as { readonly dependencies?: Record<string, string>; readonly devDependencies?: Record<string, string> };
  const asked = manifest.devDependencies?.["effect-ci"] ?? manifest.dependencies?.["effect-ci"];
  if (!asked || /^(workspace|link|file|portal):/.test(asked)) return undefined;
  // pnpm and Bun name it `effect-ci@1.2.3`, npm "node_modules/effect-ci", and Yarn gives the version under it.
  const found = new Set([...lockfile.matchAll(/(?:^|["'\s])effect-ci@(\d+\.\d+\.\d+[\w.+-]*)|"node_modules\/effect-ci": \{\s*"version": "([^"]+)"|^"?effect-ci@[^\n]*:\n\s+version:? "?([\w.+-]+)/gm)]
    .map(match => match[1] ?? match[2] ?? match[3]!));
  return found.size === 1 ? [...found][0] : found.size === 0 && /^\d+\.\d+\.\d+/.test(asked) ? asked : undefined;
};
/** The CI.image a plan asks for (CI_IMAGE_REQUIRED). Read from the plan alone, never from what a command printed. */
export const imageAsked = (planned: unknown): string | undefined => {
  const message = planError(planned);
  return typeof message === "string" && message.includes("CI_IMAGE_REQUIRED:") ? message : undefined;
};

/** The checks that run in the run's first image although a later step asks for its own (`CI.image` inside a step): those
 * every other check waits for, and no other check runs on its own way (its Container's image would have to match). What
 * passed them in that image counts, as on any run. `planned` is the whole plan, made as if in the image asked for. */
export const checksBeforeImage = (planned: unknown, imaged: ReadonlyArray<string>, event?: CI.Event): ReadonlyArray<PlannedCheck> => {
  const all = plannedChecks(planned, event) ?? [];
  const inImage = new Set(imaged.map(hostStep));
  const follows = (check: PlannedCheck, id: string): boolean => check.after.some(other => other === id || all.some(next => next.stepId === other && follows(next, id)));
  let before = all.filter(check => !inImage.has(check.stepId));
  for (let count = -1; count !== before.length;) {
    count = before.length;
    const others = all.filter(check => !before.includes(check));
    before = before.filter(check => others.every(other => follows(other, check.stepId)) && check.after.every(id => before.some(item => item.stepId === id)));
  }
  return before.length === all.length ? [] : before;
};

/** Where the host checks a run's commit out (the runner's default target directory). */
export const checkoutDirectory = "/workspace/repository";
/** How often a step starts over because its Container was lost while it waited for an answer. */
const maxLost = 2;
/** Vite+ keeps a workspace's results in its root: the repository's, or the project's own folder. */
const clearTaskCache = `rm -rf node_modules/.vite/task-cache ${checkoutDirectory}/node_modules/.vite/task-cache`;

/** The project's folder, and the command that installs what it needs. */
interface Installed { readonly workspace: CI.Workspace; readonly first?: CI.CommandBefore }
/** Its exit code is the package manager's, not one of `effect-ci run`'s. */
const ofInstall = (error: CI.CommandError) => error.command.startsWith("# effect-ci install\n");

/** Whether a check installed, and why, from what `projectInstall` printed. */
export const installedBy = (printed: string): Pick<CheckEnd, "dependencies" | "why"> => {
  const [, ready, why] = /^dependencies: (?:(from the project's image)|installing here: ([^;\n]*))/m.exec(printed) ?? [];
  return ready ? { dependencies: "ready" } : { dependencies: "installed", ...(why ? { why: why.trim().slice(0, 200) } : {}) };
};

/** A check its host cancelled for a newer commit: `supersededExitCode` in packages/cloudflare. */
const replacedExitCode = 130;

export interface StandaloneOptions {
  /** The event the project sees: planned checks whose `CI.when` it fails are not forked. */
  readonly event?: CI.Event;
  /** Run each check in its own Container, up to this many at once. */
  readonly containers?: number;
  /** `ci ssh`: the run is this one check, then the machine it failed in. `open` cuts that machine off from all the host gives it. */
  readonly ssh?: Pick<SshRequest, "check" | "yes"> & { readonly say: (says: SshSays) => Promise<unknown>;
    readonly open: (stepId: string) => Promise<{ readonly container: string; readonly account?: string }> };
  /** The memory of a Container no step asked a size for. */
  readonly memoryMib?: number;
  /** The host signs no receipt for what this run proves, so nobody reads what its checks report. */
  readonly unsigned?: boolean;
  /** Deletes an approval checkpoint once its run no longer needs it. Undefined: the
   * platform's 30-day snapshot TTL removes it. Never throws. */
  readonly releaseCheckpoint?: (handle: CI.WorkspaceCheckpointHandle) => Promise<void>;
  /** Whether an earlier run's pass of exactly this check command counts for this commit (its
   * reads unchanged), asked before the check's Container is prepared: a reused check starts none.
   * `waits`: it is about to run, so while another run still checks the same, that one's result comes first. */
  readonly reuse?: (check: AskedCommand, waits?: true) => Promise<boolean | { readonly commit: string; readonly why: string; readonly notes?: ReadonlyArray<string> }>;
  /** Whether the check's last approved pass counts for this commit: `command` is its command once this
   * same request is approved, `asked` the one that just stopped to ask. `sameFiles`: only a pass of a commit with the same files does,
   * and only if the checks that wait for this one (`later`, undefined when not all are known) get the same secrets as last time.
   * `ahead`: asked before the step starts, so its question isn't in this run yet. */
  readonly approved?: (check: AskedCommand & { readonly ahead?: true; readonly asked: string; readonly sameFiles: boolean; readonly later: ReadonlyArray<AskedCommand> | undefined }) => Promise<boolean>;
  /** The commit that landed later and already passed this check, when the host left it to that one: asked
   * of the host's own records, never of the check's output. */
  readonly replaced?: (stepId: string) => Promise<string | undefined>;
  /** The newest commit that landed on the default branch after this run's own; "" when the host can't tell. */
  readonly landedLater?: () => Promise<string | undefined>;
  /** Called once for each check as it ends. Never throws. */
  readonly ended?: (end: CheckEnd) => void;
  /** Where this run's page is. */
  readonly runUrl?: string;
  /** Frees a check's Container once its step ends, passed, failed or cancelled: nothing reads it
   * after its last command, and it is billed until it stops. Undefined: it stops on its own once
   * its Object goes idle (~26 s). Never throws. */
  readonly releaseCheck?: (stepId: string) => Promise<void>;
  /** Whether the check's Container is still the one its last command ran in. Undefined: a check that asks for an approval is
   * saved before it asks, not only when nobody answers soon. */
  readonly holds?: (stepId: string) => Promise<boolean>;
  /** The commit as each check checks it out, in its own Container: the run needs no checkout of its
   * own unless its plan falls back to a Container. Undefined: checks share the run's checkout. */
  readonly checkout?: CI.Workspace;
  /** The checks that passed before the run started again in its CI.image (`ImageAsk.checked`): they don't run again. */
  readonly checked?: ReadonlyArray<string>;
  /** The checks it left to a commit that landed later before it started again (`ImageAsk.replaced`). */
  readonly alreadyReplaced?: Replaced;
  /** Called with every check the run left to a commit that landed later, those that follow one included. */
  readonly onReplaced?: (replaced: Replaced) => void;
  /** Called when the run's plan asks for a CI.image and every check before it passed, just before the run fails.
   * The one way the host learns of it: a command can print anything into the run's error. */
  readonly askImage?: (ask: ImageAsk) => void;
  /** Frees the run's own Container once a plan that needed one is made. Never throws. */
  readonly releasePlan?: () => Promise<void>;
  /** The host's effect-ci and the project's; undefined when the commit doesn't say. */
  readonly versions?: () => Promise<CliVersions | undefined>;
  /** Plans the project with no Container (plan-isolate.ts): planScript's output and what it read, or
   * why it can't (the host then plans in a Container, and the run says so). `image`: as if in that one.
   * `failed`: the checks that failed, for what comes next. */
  readonly planInIsolate?: ((goals: ReadonlyArray<string>, workflowPath: string, image?: string, failed?: ReadonlyArray<CIInternal.FailedCheck>) => Promise<SandboxPlan | { readonly refused: string }>) | undefined;
  /** How this run was planned, for what a later push of the same files, or of files no check read, is answered from
   * (kept-plan.ts). Undefined once a check failed: what came next wasn't in that plan. */
  readonly planned?: (plan: RunPlan | undefined) => void;
  /** An earlier Container's plan, when nothing it read changed: this run plans with no Container. */
  readonly keptPlan?: () => Promise<RunPlan | undefined>;
}

/** The checks that wait for `check`, maybe through others. Undefined after a failure, or when one could change what comes next. */
const checksAfter = (check: PlannedCheck & Pick<CheckMarks, "failed">, all: ReadonlyMap<string, PlannedCheck>): ReadonlyArray<PlannedCheck> | undefined => {
  const checks = [...all.values()], later = new Set([check.stepId]);
  if (check.failed?.length || checks.some(({ recovers }) => recovers)) return undefined;
  for (let count = 0; count !== later.size;) { count = later.size; for (const other of checks) if (other.after.some(id => later.has(id))) later.add(other.stepId); }
  return checks.filter(({ stepId }) => stepId !== check.stepId && later.has(stepId));
};

/** A check's exact command, as the host runs it, and its folder, with the secrets it is granted by name: what `reuse` looks up. */
export interface AskedCommand { readonly stepId: string; readonly command: string; readonly cwd: string; readonly secrets: ReadonlyArray<string>;
  /** What it is given of this run's own questions (`PlannedCheck.given`). Only this run compares it: nothing keeps it. */
  readonly answers?: Readonly<Record<string, string>> }
/** A check the run starts with: it waits for no other, and asks for no approval. */
export type FirstCheck = Pick<PlannedCheck, "stepId" | "container" | "conditional">;
const planOf = (checks: ReadonlyArray<PlannedCheck>) => ({ checks: checks.map(check => check.stepId),
  first: checks.filter(({ after, approval }) => !after.length && !approval).map(({ stepId, container, conditional }): FirstCheck => ({ stepId, ...(container ? { container } : {}), ...(conditional ? { conditional } : {}) })) });
/** A run's plan: its checks, and what it depends on: files the sandbox read, or the command a Container ran, traced as a check is. */
export type RunPlan = { readonly checks: ReadonlyArray<string>; readonly first: ReadonlyArray<FirstCheck> } & (
  | { readonly reads: ReadonlyArray<string>; readonly dirs: ReadonlyArray<string> }
  | { readonly asked: AskedCommand; readonly text: string });

export interface SandboxPlan {
  /** `planned.imaged`: the steps that ask for another image, when only some steps do. */
  readonly planned: unknown;
  readonly reads: ReadonlyArray<string>;
  readonly dirs: ReadonlyArray<string>;
  /** The goals it planned: the run's, or an empty ci.ts's usual scripts. */
  readonly goals: ReadonlyArray<string>;
}

/** The commands a run gives its checks, and the reuse question of each. A push that plans its commit itself asks the very same. */
export const checkCommands = ({ root, targets = [], workflow, verbose, force, reports, trusted, event }: { readonly root: string; readonly targets?: ReadonlyArray<string>; readonly workflow?: string | undefined;
  readonly verbose?: 1 | 2 | undefined; readonly force?: true | undefined; readonly reports: boolean; readonly trusted: boolean; readonly event?: CI.Event | undefined }) => {
  // Explicit local execution cannot recurse into the host's remote endpoint.
  // Images built from Dockerfile.standalone carry the runtime; others have the
  // published CLI from the self-host's setup command. The host's own CLI runs,
  // not a project-installed effect-ci (EFFECT_CI_NO_LOCAL, see local-cli.ts).
  const cli = ["r='node /opt/effect-ci/src/hosted.ts'; [ -f /opt/effect-ci/src/hosted.ts ] || r='env HOME=/home/node EFFECT_CI_NO_LOCAL=1 effect-ci';",
    // A host deployed with EFFECT_CI_CLI_PACKAGE (testing an unreleased CLI) runs that build.
    "[ -z \"${EFFECT_CI_CLI_PACKAGE:-}\" ] || r=\"env HOME=/home/node EFFECT_CI_NO_LOCAL=1 npx --yes --package=$EFFECT_CI_CLI_PACKAGE effect-ci\";"];
  const flags = [...(workflow ? [`--workflow=${workflow}`] : []),
    // Its stderr logs return in this step's output, in order, on the remote event stream.
    ...(verbose === 2 ? ["-vv"] : verbose === 1 ? ["-v"] : []), ...(force ? ["--force"] : [])];
  // Whole-project runs report their passing checks for the host to sign (issueHostReceipts).
  // A monorepo project's run reports into the repository's own `.git`, above its directory.
  const reporting = reports && !targets.length;
  const evidenceFile = root === "." ? hostEvidenceFile : `${root.split("/").map(() => "..").join("/")}/${hostEvidenceFile}`;

  // Approved gates answer only their own step (EFFECT_CI_APPROVAL_<STEP>=true), bound to its request.
  // A check's first line names it: the branch coordinator labels its decisions with it.
  const goalsCommand = (goals: ReadonlyArray<string>, check: boolean, named: boolean, approved: ReadonlyArray<HostApproval>,
    marks: CheckMarks = {}): string =>
    // A step without an export runs by its id, out of what this run was asked for.
    [...(check ? [`# effect-ci run ${marks.byId ? `--step ${JSON.stringify(goals[0])}` : goals.join(" ")}\n`] : []),
      // For its Container's Object, and no part of what a pass is looked up by (branch-supersede.ts `checkKey`).
      ...(check && marks.work ? [`${CIInternal.keptWorkMark}${marks.work}\n`] : []),
      ...(check && marks.brings && !approved.length && !force ? [`${CIInternal.broughtMark}${JSON.stringify({ id: marks.brings.id, stepId: marks.brings.stepId, command: goalsCommand([marks.brings.target], true, trusted, [], marks.brings) })}\n`] : []),
      ...cli,
      // In another image than the host chose, nothing is reused and nothing it proves is recorded.
      `[ ! -e ${CIInternal.otherImageFile} ] || unset VP_REMOTE_CACHE_URL VP_REMOTE_CACHE;`,
      // An approval of a scheduled run never counts for a push: the step may do something else there.
      ...(approved.length && event && event._tag !== "Push" ? [`: ${event._tag};`] : []),
      // Steps that passed before a question keep their receipts: they don't run again after the yes.
      ...(reporting && !marks.noReceipts ? [...(approved.length ? [] : [`rm -f ${evidenceFile};`]), `EFFECT_CI_HOST_EVIDENCE="$([ -e ${CIInternal.otherImageFile} ] || echo "$PWD/${evidenceFile}")"`] : []),
      ...(named && !marks.noReceipts ? [`EFFECT_CI_TRUSTED_EVIDENCE="$([ -e ${CIInternal.otherImageFile} ] || echo ${trustedEvidencePath})"`] : []),
      ...(check ? [checkRunMarker] : []),
      ...(marks.answers ? [`${CIInternal.answerVariable}="$PWD/${root === "." ? answerFile : `${root.split("/").map(() => "..").join("/")}/${answerFile}`}"`] : []),
      ...(marks.asks && marks.given ? [`${CIInternal.answersVariable}=${answersPath}`] : []),
      ...(marks.untraced ? [CIInternal.untracedCheckMarker] : []), ...(marks.always || (marks.asks && !marks.given) ? [CIInternal.alwaysCheckMarker, ...(marks.why ? [`${CIInternal.alwaysCheckWhy}${shellQuote(marks.why)}`] : [])] : []), ...(marks.approval ? [CIInternal.approvalCheckMarker] : []), ...(marks.afterSecrets ? [CIInternal.afterSecretsMarker] : []),
      "EFFECT_CI_HOSTED_APPROVALS=1 EFFECT_CI_HOST_WORKSPACE=1 EFFECT_CI_INSTALL_TRACE=/workspace/.effect-ci-install.json",
      ...approvalVariables(approved),
      ...(marks.byId && marks.failed?.length ? [`EFFECT_CI_FAILED_CHECKS=${shellQuote(JSON.stringify([...marks.failed].sort((a, b) => a.id < b.id ? -1 : 1)))}`] : []),
      ...(marks.failures ? [`EFFECT_CI_FAILURE=${shellQuote(JSON.stringify(marks.failures))}`] : []),
      "$r run", ...(marks.byId ? [...targets, `--step=${shellQuote(goals[0]!)}`] : goals), ...(marks.needs ?? []).map(id => `--needs=${shellQuote(id)}`), ...(marks.loaded ? ["--loaded"] : []), ...flags,
      "--format=text"].join(" ");
  /** The folder a check's command runs in. */
  const checkDirectory = root === "." ? checkoutDirectory : `${checkoutDirectory}/${root}`;
  /** A check as the host's reuse question names it. */
  const askedCheck = (check: PlannedCheck): AskedCommand =>
    ({ stepId: check.stepId, command: goalsCommand([check.target], true, trusted, [], check), cwd: checkDirectory, secrets: check.secrets, ...(check.given ? { answers: check.given } : {}) });
  return { cli, flags, reporting, goalsCommand, askedCheck, checkDirectory };
};

/** The checks of a plan that a push may answer by itself, and what this event skips. Undefined when a run has to decide: the workflow
 * goes on after them or could, one asks a person or always runs, or the plan isn't the whole of it. */
export const answerableChecks = (planned: unknown, event?: CI.Event): { readonly checks: ReadonlyArray<PlannedCheck>; readonly skipped: ReadonlyArray<string> } | undefined => {
  const next = splitPlan(planned, event);
  if (!next || !("checks" in next) || !next.passes || !next.checks.length) return undefined;
  if (next.checks.some(({ always, approval, question, recovers, looks, needs }) => always || approval || question || recovers || looks || needs)) return undefined;
  return { checks: next.checks, skipped: skippedSteps(planned, event) };
};

/** Host chooses checkout/root; authored workflow discovery and execution happen
 * only in unprivileged workspaces through the same CLI used locally.
 *
 * With `containers`, the host runs each check: `project workflow` plans the project
 * in a Container (`effect-ci plan --format=json`) and each planned check runs in
 * its own Container from the run's image, with its own checkout, up to
 * `containers` at once. A plan the CLI can't make fails the run.
 * Without `containers`, the whole workflow is one action. */
export function standaloneProgram(root: string, targets: ReadonlyArray<string> = [], workflow?: string, verbose?: 1 | 2, force?: true,
  trusted?: () => Promise<ReadonlyArray<TrustedEvidence>>, report?: (lines: string) => Promise<unknown>,
  options: StandaloneOptions = {}) {
  const relativePath = (value: string) => value.length <= 1024 && /^[a-zA-Z0-9_@./-]+$/.test(value) &&
    value.split("/").every(part => part !== "" && part !== "." && part !== "..");
  if ((root !== "." && !relativePath(root)) || (workflow !== undefined && workflow !== "." && !relativePath(workflow))) {
    throw new Error("Invalid project path");
  }
  // Validate even for direct workflow-binding callers, before touching a workspace.
  if (targets.length > 16 || new Set(targets).size !== targets.length ||
      targets.some(target => !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(target))) {
    throw new Error("Invalid project goals");
  }
  const checkout = CI.step(
    "checkout",
    function* () {
        const source = yield* CI.Source;
        const workspace = yield* source.checkout();
        return workspace;
      },
  );
  /** What installs the project's dependencies from its lockfile, and the project's folder. `then`: a command that runs with it. */
  const installOf = (repository: CI.Workspace, printed?: CI.CommandBefore["printed"], then?: string) => Effect.gen(function* () {
    const workspace = root === "." ? repository : repository.directory(root);
    const packageJson = yield* workspace.readFile("package.json");
    // Each read is a step of the run (~80 ms), and nothing has changed this file since.
    const files = { readFile: (path: string) => path === "package.json" ? Effect.succeed(packageJson) : workspace.readFile(path), exists: (path: string) => workspace.exists(path) };
    const by = (install: string, at = workspace, folder?: string): Installed =>
      ({ workspace, first: { workspace: at, command: [projectInstall(install, folder), ...(then ? [then] : [])].join(" && "), ...(printed && install !== noInstall ? { printed } : {}) } });
    const without: Installed = { workspace, ...(then ? { first: { workspace, command: then } } : {}) };
    const nothing = packageJson !== undefined && (yield* CIInternal.installsNothing(files));
    if (nothing && root === ".") return by(noInstall);
    const own = packageJson === undefined || nothing ? undefined : yield* CI.packageManagerOf(files).pipe(Effect.orElseSucceed(() => undefined));
    if (own) return by(CI.lockedInstall[own]);
    if (root === "." && packageJson !== undefined) return by(CI.lockedInstall[yield* CI.packageManagerOf(files)]);
    // A subdirectory without its own lockfile installs from the repository root's
    // lockfile, as a root `pnpm install` on ubuntu-latest would give it. pnpm narrows
    // that to the project's workspace closure (`{dir}...`; a bare `./dir...` path
    // selector drops the dependencies) plus the root's own dependencies, which it
    // always links. A directory with no package.json resolves modules through the
    // root, so it gets the root's closure.
    if (root === "." || (yield* repository.readFile("package.json")) === undefined) return without;
    const manager = yield* CI.packageManagerOf(repository).pipe(Effect.orElseSucceed(() => undefined));
    if (!manager) return without;
    const shared = manager !== "pnpm" ? CI.lockedInstall[manager]
      : `pnpm install --frozen-lockfile --filter '{${packageJson === undefined ? "." : `./${root}`}}...'`;
    return by(packageJson === undefined ? shared : `${shared} && { ${listed(manager, root)} || (cd './${root}' && npm install --no-package-lock); }`, repository, root);
  });
  const install = (repository: CI.Workspace) => installOf(repository).pipe(Effect.flatMap(({ workspace, first }) => first
    ? first.workspace.exec(first.command, { [CIInternal.uncached]: true }).pipe(Effect.as(workspace)) : Effect.succeed(workspace)));
  // A push without an authored workflow runs the project's usual CI scripts.
  // An empty .agents/ci.ts authors nothing, so it means the usual scripts too.
  const goalsOf = (workspace: CI.Workspace) => Effect.gen(function* () {
    if (targets.length || workflow) return targets;
    for (const extension of ["ts", "mts", "js", "mjs"]) {
      const text = yield* workspace.readFile(`.agents/ci.${extension}`);
      if (typeof text === "string" && text.trim() !== "") return targets;
    }
    const [text, config, jsonc, pnpm] = yield* Effect.forEach(["package.json", "turbo.json", "turbo.jsonc", "pnpm-workspace.yaml"], name => workspace.readFile(name));
    const manifest = text === undefined ? {} : JSON.parse(text) as CIInternal.TurboManifest;
    const names = yield* Effect.try(() => ({ ...manifest.scripts, ...CIInternal.turboProject(manifest, config ?? jsonc, pnpm) })).pipe(Effect.orElseSucceed(() => manifest.scripts ?? {}));
    return CIInternal.usualScripts(names);
  });
  const { cli, flags, reporting, goalsCommand, askedCheck, checkDirectory } = checkCommands({ root, targets, workflow, verbose, force, reports: report !== undefined, trusted: trusted !== undefined, event: options.event });

  /** After a no: undoes a step that passed before the question. No check, and nothing it proves is recorded. */
  const undoCommand = (id: string) => [...cli, `${CIInternal.undoVariable}=1 EFFECT_CI_HOSTED_APPROVALS=1 EFFECT_CI_HOST_WORKSPACE=1`,
    "$r run", ...targets, `--step=${shellQuote(id)}`, ...flags.filter(flag => flag !== "--force"), "--force --format=text"].join(" ");

  const allReused = async (checks: ReadonlyArray<PlannedCheck> | undefined) => {
    if (!checks || !options.reuse) return false;
    for (const check of checks) if (!await options.reuse(askedCheck(check)).catch(() => false)) return false;
    return true;
  };
  /** The checks whose question this commit's own plan asks: never a kept plan's, whose text may hold an earlier day. */
  const asksNow = new Set<string>();
  /** Its question was answered before and nothing it read changed, so no Container has to ask it. Only when nothing after it
   * runs either: each is reused, or its own question was answered the same way. With such a question after it, only the same files count,
   * as when a run asks. */
  const approvedBefore = async (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>): Promise<boolean> => {
    const { question, stepId } = check, later = checksAfter(check, all), next = question && nextApproval([], question);
    if (!next || !later || !options.approved || !options.reuse || force || check.always || check.asks || later.some(({ asks }) => asks) || !asksNow.has(stepId)) return false;
    let sameFiles = false;
    for (const each of later) if (!await options.reuse(askedCheck(each))) { sameFiles = true; if (!await approvedBefore(each, all)) return false; }
    const { command: asked, ...rest } = askedCheck(check);
    return options.approved({ ...rest, asked, command: goalsCommand([check.target], true, trusted !== undefined, next, check), ahead: true, sameFiles, later: later.map(askedCheck) });
  };

  /** Evidence from receipts this host signed and verified, as the command that writes it. The CLI reads it once at
   * startup, before any project module, and reuses a check only when this checkout still has every input it names.
   * A check's command is the same on every commit (its supersede key), so it always names the file. */
  type Evidence = { readonly write: string; readonly named: boolean };
  /** What a check's first command starts with. */
  type CheckStart = { readonly evidence: Evidence | undefined; readonly first: CI.CommandBefore | undefined };
  const evidenceFor = (check: boolean, given?: PlannedCheck["given"]): Effect.Effect<Evidence | undefined> => Effect.gen(function* () {
    const evidence = trusted && (force ? [] : yield* Effect.promise(trusted)), named = !!evidence && (check || evidence.length > 0);
    if (!named && !given) return undefined;
    const file = (path: string, content: unknown) => {
      const body = JSON.stringify(content);
      if (body.includes("EFFECT_CI_EOF")) throw new Error("Unexpected evidence");
      return `cat > ${path} <<'EFFECT_CI_EOF'\n${body}\nEFFECT_CI_EOF`;
    };
    return { named, write: [...(named ? [file(trustedEvidencePath, evidence)] : []), ...(given ? [file(answersPath, given)] : [])].join("\n") };
  });

  /** Run `goals` with the CLI in `workspace`, answering approvals, and report its passing checks.
   * Its one `effect-ci run` command is granted `secrets`: the host gives it those and no others. */
  const runGoals = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean, secrets: ReadonlyArray<string>, marks: CheckMarks = {}, start?: CheckStart) => {
    // Approval checkpoints this call took: released when it ends, whether the step was
    // approved and ran, was rejected, or failed. The container may resume from one until then.
    const held: Array<CI.WorkspaceCheckpointHandle> = [];
    const release = Effect.promise(async () => {
      for (const handle of held.splice(0)) await options.releaseCheckpoint?.(handle).catch(() => undefined);
    });
    return Effect.ensuring(runGoalsHolding(workspace, goals, check, held, secrets, marks, start), release);
  };
  const runGoalsHolding = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean,
    held: Array<CI.WorkspaceCheckpointHandle>, secrets: ReadonlyArray<string>, marks: CheckMarks, start?: CheckStart) => Effect.gen(function* () {
    const evidence = start ? start.evidence : yield* evidenceFor(check), named = evidence?.named === true;
    const writeEvidence = (target: CI.Workspace) => evidence ? target.exec(evidence.write, { diagnostic: true }) : Effect.succeed(target);
    if (!start) yield* writeEvidence(workspace);
    const command = (approved: ReadonlyArray<HostApproval>) => goalsCommand(goals, check, named, approved, marks);
    // The project's workflow asked CI.Approval, which the workspace CLI cannot
    // answer. The host asks its own approval (the run's event stream, so
    // `effect-ci push` can prompt; the approval route; Slack), like a GitHub
    // environment gate. The workspace is checkpointed so no container is held
    // while it waits long, and restored to run again with that one step approved.
    // The first question is asked before that: a quick yes goes on in the same container.
    // Rejection fails the run.
    const attempt = (target: CI.Workspace, approved: ReadonlyArray<HostApproval>, first?: CI.CommandBefore, lost = 0): Effect.Effect<CI.Workspace, unknown, any> =>
      target.exec(command(approved), { [CIInternal.grantedSecrets]: secrets, ...(marks.given ? { [CIInternal.givenAnswers]: marks.given } : {}), ...(first ? { [CIInternal.before]: first } : {}) }).pipe(Effect.catchIf(
        (error): error is CI.CommandError => error instanceof CI.CommandError && !ofInstall(error) && error.exitCode === approvalExitCode &&
          approvalRequestOf(error) !== undefined,
        error => Effect.gen(function* () {
          const request = approvalRequestOf(error)!;
          const next = nextApproval(approved, request);
          if (!next) return yield* Effect.fail(error);
          // The step's last run asked the same and was approved, and nothing it read changed since.
          // What waits for it would be reused too: nothing new ships. Else only the same files count.
          if (check && marks.stepId && options.approved && !force && !marks.asks && !marks.later?.some(({ asks }) => asks) && (yield* Effect.promise(async () => options.approved!({ stepId: marks.stepId!, command: command(next), asked: command(approved), cwd: checkDirectory, secrets,
            sameFiles: marks.followed === true && !await allReused(marks.later), later: marks.later?.map(askedCheck) }).catch(() => false)))) {
            yield* Effect.logInfo(`${request.stepId}: ⚡ previously approved: ${request.title}: same request, inputs unchanged, reused`);
            return target;
          }
          // The container may stop while the run waits; keep the installed checkout.
          let saved: CI.WorkspaceCheckpoint | undefined;
          const save = target.checkpoint(`awaiting approval ${approved.length + 1}`).pipe(Effect.map(checkpoint => { saved = checkpoint; held.push(checkpoint.handle); }));
          // Its container may be lost while it is kept: then the step starts over and asks again. Not one that did
          // something it can undo, or what an earlier yes allowed: saved first, that never runs again.
          const keeps = check && marks.stepId && options.holds && !approved.length && !undoOf(error).length;
          if (!keeps) yield* save;
          const services = yield* Effect.context<any>();
          let gone = false;
          const kept: CIInternal.HeldApproval | undefined = keeps ? { ms: approvalHoldMs, here: () => options.holds!(marks.stepId!), lost: () => { gone = true; },
            save: () => Effect.runPromiseWith(services)(save) } : undefined;
          const approval = yield* CI.Approval;
          const answered = Effect.tapError(approval.request({
            ...(kept ? { [CIInternal.heldApproval]: kept } : {}),
            // Asked again with another request, or by a step that started over: another approval, never the first one's answer replayed.
            id: approved.some(entry => entry.stepId === request.stepId) ? `${request.stepId} ${request.key}` : lost ? `${request.stepId} again ${lost}` : request.stepId,
            title: request.title,
            summary: request.summary,
            ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
            ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
            ...(request.slack ? { [CIInternal.slackChannel]: request.slack } : {}),
          }), () => gone ? Effect.void : Effect.sync(() => { if (marks.stepId === hostStep(request.stepId)) ownFailures.add(marks.stepId); else if (marks.stepId && !marks.needs?.includes(request.stepId)) prerequisiteFailures.add(marks.stepId); }).pipe(Effect.andThen(Effect.gen(function* () {
            const undo = undoOf(error);
            if (!undo.length) return;
            // The answer may come hours later: what is live by then is the newer commit's.
            const later = yield* Effect.promise(async () => options.landedLater?.().catch(() => ""));
            if (later !== undefined) return yield* Effect.logWarning(`${undo.join(", ")}: not run after the no: ${later ? `${later.slice(0, 7)} landed later, and this would undo its deploy` : "couldn't tell whether a newer commit landed"}`);
            const restored = yield* saved!.restore();
            yield* restored.exec(clearTaskCache, { diagnostic: true });
            for (const id of undo) yield* restored.exec(undoCommand(id), { [CIInternal.grantedSecrets]: secrets }).pipe(
              Effect.catch(() => Effect.logError(`${id}: this rollback failed after the approval was refused, so what it undoes is still live`)));
          }))));
          yield* Effect.catchIf(answered, () => gone && lost < maxLost, () => Effect.void);
          if (gone) {
            yield* Effect.logWarning(`${request.stepId}: its Container was lost while it waited for an answer. It starts over and asks again`);
            return yield* attempt(target, approved, start?.first, lost + 1);
          }
          const restored = saved ? yield* saved.restore() : target;
          // The steps before the question run again. Vite+ would replay them and bring back what they deleted.
          yield* restored.exec(clearTaskCache, { diagnostic: true });
          yield* writeEvidence(restored);
          return yield* attempt(restored, next);
        }),
      ));
    const passed = yield* attempt(workspace, [], start?.first);
    // Reading it is a step of the run (~80 ms).
    if (reporting && !options.unsigned && !marks.noReceipts) {
      // A workspace reads only below itself: read from the repository root.
      const base = root === "." ? passed.cwd : passed.cwd.slice(0, -(root.length + 1));
      const repository = root === "." ? passed : passed.kind === "remote"
        ? CI.Workspace.remote(passed.id!, base, passed.revision) : CI.Workspace.local(base);
      const lines = yield* repository.readFile(hostEvidenceFile).pipe(Effect.orElseSucceed(() => undefined));
      if (lines) yield* Effect.promise(() => report!(lines));
    }
    return passed;
  });

  const fanOut = options.containers !== undefined;
  /** Plans in `workspace`, the project's folder of `repository`: planScript's output. `failed`: the checks that failed. */
  const planCommandIn = (goals: ReadonlyArray<string>, repository: CI.Workspace, failed: ReadonlyArray<CIInternal.FailedCheck> = []) => {
    // The plan goes in the repository's own `.git`, above a monorepo project's directory.
    const written = root === "." ? planFile : `${root.split("/").map(() => "..").join("/")}/${planFile}`;
    const planFlags = flags.filter(flag => flag.startsWith("--workflow")).join(" ");
    // As the host workspace, as each check's `effect-ci run` is: a local run's `git status`
    // reads every file, and the traced plan would depend on the whole tree.
    // Traced as a check is, so a later run knows what it read: never after a failure, whose plan is only that run's.
    const planCommand = [...cli, `${failed.length ? "" : `${checkRunMarker} ${CIInternal.planCheckMarker} `}R="$r" GOALS='${goals.join(" ")}' FLAGS='${planFlags}' EFFECT_CI_HOST_WORKSPACE=1 EFFECT_CI_FAILED_CHECKS=${shellQuote(JSON.stringify(failed))}`,
      `node --input-type=module > ${written} <<'EFFECT_CI_PLAN' || true\n${planScript}\nEFFECT_CI_PLAN`].join(" ");
    const asked = `# effect-ci plan\nrm -f ${written}; ${planCommand}`;
    let text: string | undefined;
    const planIn = (workspace: CI.Workspace) => Effect.gen(function* () {
      yield* workspace.exec(asked, { [CIInternal.uncached]: true });
      const plan = text = yield* repository.readFile(planFile).pipe(Effect.orElseSucceed(() => undefined));
      return plan ? yield* Effect.try(() => JSON.parse(plan) as unknown).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
    });
    return { asked, planIn, text: () => text };
  };
  /** `ci ssh` can't do it: nothing of the project's ran. */
  const refuseSsh = (message: string) => Effect.promise(() => options.ssh!.say({ is: "refused", message })).pipe(Effect.andThen(Effect.fail(new PlanFailed({ message }))));
  const noChecks = "this workflow runs whole, in one Container: ci ssh only opens a check that runs by itself";
  const noticedWith = (lines: ReadonlyArray<string>) => lines.length ? { notice: lines.join("\n") } : {};
  /** Plans the project here. A workflow that can't be planned fails the run with its error: nothing runs, lands or deploys.
   * One whose plan lists a check the workflow makes as it runs, runs whole here instead. */
  const project = CI.step<Partial<NextChecks> & { readonly checkedOut?: true; readonly notice?: string; readonly image?: string }>("project workflow", function* () {
    const planning = (yield* CI.executionMode) === "plan";
    // Planned with no Container: this commit's manifest (plan-manifest.ts), made for each run.
    const sandboxed: Promise<SandboxPlan | { readonly refused: string }> | undefined = !fanOut || planning ? undefined
      : root !== "." ? Promise.resolve({ refused: `the project is in ${root}, not the repository's root` })
      : options.planInIsolate?.(targets, workflow ?? ".agents/ci.ts").catch(error => ({ refused: error instanceof Error ? error.message : String(error) }))
        ?? Promise.resolve({ refused: "this host has no plan sandbox" });
    const versions = planning ? undefined : yield* Effect.promise(async () => options.versions?.().catch(() => undefined));
    const differs = versions && versions.host !== versions.project ? [versionsText(versions)] : [];
    const isolated = sandboxed && (yield* Effect.promise(() => sandboxed));
    if (isolated && !("refused" in isolated)) {
      // Its CI.image: the host starts the run again in it, once the checks that come first and need no image have passed here.
      const asked = planError(isolated.planned), imaged = (isolated.planned as { readonly imaged?: ReadonlyArray<string> } | undefined)?.imaged;
      const image = typeof asked === "string" ? /"(image-[0-9a-f]{12})"/.exec(asked)?.[1] : undefined;
      if (image && imaged) {
        const whole = yield* Effect.promise(() => options.planInIsolate!(targets, workflow ?? ".agents/ci.ts", image).catch(() => ({ refused: "" })));
        const before = "refused" in whole || planError(whole.planned) !== undefined ? [] : checksBeforeImage(whole.planned, imaged, options.event);
        if (before.length) return { checks: before, image: asked as string };
      }
      if (imageAsked(isolated.planned)) return { image: imageAsked(isolated.planned)! };
      const failure = planFailure(isolated.planned);
      if (failure !== undefined) return yield* planFailed(failure, versions);
      const unchecked = nothingChecked(isolated.planned, options.event);
      if (unchecked) return yield* unchecked;
      const next = splitPlan(isolated.planned, options.event);
      if (!next || !("checks" in next)) {
        const unreadable = unreadablePlan(isolated.planned, options.event);
        if (unreadable) return yield* unreadable;
        const lost = sizeLost(isolated.planned, options.event, options.memoryMib);
        if (lost) return yield* lost;
        // What comes next isn't known ahead, or there are no checks: it runs whole, with nothing left to plan. Each command
        // gets only the secrets its own step declares (packages/ci/SECRET.md).
        if (options.ssh) return yield* refuseSsh(noChecks);
        yield* Effect.logInfo("planned with no Container: no check runs by itself, so the whole workflow runs here");
        const repository = yield* checkout;
        yield* runGoals(yield* install(repository), isolated.goals, false, planSecrets(isolated.planned, options.event));
        return noticedWith([...differs, ...skippedSteps(isolated.planned, options.event)]);
      }
      yield* Effect.logInfo(`planned ${next.checks.length} checks with no Container`);
      for (const { stepId } of next.checks) asksNow.add(stepId);
      options.planned?.({ ...planOf(next.checks), reads: isolated.reads, dirs: isolated.dirs });
      return { ...next, ...noticedWith([...differs, ...skippedSteps(isolated.planned, options.event)]) };
    }
    // Never silent: planning here costs a checkout and a Container on every push (4-9 s).
    const kept = !planning && !targets.length && !workflow ? yield* Effect.promise(async () => options.keptPlan?.().catch(() => undefined)) : undefined;
    const again = kept && "text" in kept ? JSON.parse(kept.text) as unknown : undefined, next = splitPlan(again, options.event);
    if (kept && next && "checks" in next) {
      yield* Effect.logInfo("planned with no Container: nothing the last plan read changed");
      options.planned?.(kept);
      return { ...next, ...noticedWith([...differs, ...skippedSteps(again, options.event)]) };
    }
    const notice = isolated ? `planned in a Container, not the sandbox: ${isolated.refused}` : undefined;
    if (notice) yield* Effect.logWarning(notice);
    const notices = [...differs, ...notice ? [notice] : []];
    let skipped = noticedWith(notices);
    const repository = yield* checkout;
    if (fanOut && planning)
      // The Worker's own plan can't see the project's checks: a stand-in marks the
      // checkout as forked. Each check checks the commit out in its own Container.
      return { checks: [{ target: "planned checks", stepId: "planned checks", after: [], secrets: [] }] };
    const unInstalled = root === "." ? repository : repository.directory(root);
    const goals = yield* goalsOf(unInstalled);
    // The whole workflow in one command (no plan to fork): granted every secret the plan declares.
    let declared: ReadonlyArray<string> = [];
    let installed: CI.Workspace | undefined;
    if (fanOut) {
      const { asked, planIn, text } = planCommandIn(goals, repository);
      // The CLI brings its own @effect-ci/ci and effect, so most workflows plan before any
      // install (seconds, not the install's minute). One that imports the project's own
      // dependencies fails to load; it plans again once they are installed.
      let plan = yield* planIn(unInstalled);
      // The workflow runs in a CI.image: stop here, so the host starts the run again in that image,
      // before anything runs in this one (host-images.ts).
      if (imageAsked(plan)) return { image: imageAsked(plan)!, ...skipped };
      if (!plannedChecks(plan, options.event)) plan = yield* planIn(installed = yield* install(repository));
      if (imageAsked(plan)) return { image: imageAsked(plan)!, ...skipped };
      const failure = planFailure(plan);
      if (failure !== undefined) return yield* planFailed(failure, versions);
      const unchecked = nothingChecked(plan, options.event);
      if (unchecked) return yield* unchecked;
      const next = splitPlan(plan, options.event);
      skipped = noticedWith([...notices, ...skippedSteps(plan, options.event)]);
      declared = planSecrets(plan, options.event);
      if (next && "checks" in next) {
        options.planned?.({ ...planOf(next.checks), asked: { stepId: "project workflow", command: asked, cwd: checkDirectory, secrets: [] }, text: text()! });
        return { ...next, checkedOut: true, ...skipped };
      }
      const unreadable = unreadablePlan(plan, options.event);
      if (unreadable) return yield* unreadable;
      const lost = sizeLost(plan, options.event, options.memoryMib);
      if (lost) return yield* lost;
    }
    if (options.ssh) return yield* refuseSsh(noChecks);
    yield* runGoals(installed ?? (yield* install(repository)), goals, false, declared);
    return skipped;
  });
  /** One planned check, in its own Container: a fresh checkout of the commit in the
   * run's image, its install, then `effect-ci run <target>`. */
  const checks = new Map<string, Effect.Effect<unknown, unknown, any>>();
  /** What each check that ran here did, for `ended`. */
  const seen = new Map<string, Partial<CheckEnd>>();
  /** The checks whose own step failed, or refused its approval: what it needs passed. */
  const ownFailures = new Set<string>();
  /** Those where something they need failed. Any other end isn't one the code can go on from: it crashed, was cancelled, its
   * Container was lost, or a step failed that the workflow asks for before it. */
  const prerequisiteFailures = new Set<string>();
  const saw = (check: PlannedCheck, what: Partial<CheckEnd>) => { seen.set(check.stepId, { ...seen.get(check.stepId), ...what }); };
  /** What a question's command left for its run. */
  const answerIn = (repository: CI.Workspace): Effect.Effect<CIInternal.Answer, never, any> => repository.readFile(answerFile).pipe(
    Effect.flatMap(text => Effect.try(() => JSON.parse(text ?? "") as CIInternal.Answer)), Effect.orElseSucceed((): CIInternal.Answer => ({ no: "gave no answer" })));
  /** `check`, given what the run's own questions answered. One that gave nothing to compare: it always runs, and asks for itself. */
  const withAnswers = (check: PlannedCheck, answered: ReadonlyMap<string, CIInternal.Answer>): PlannedCheck => {
    if (!check.asks || check.always) return check;
    const given = check.asks.map(id => [id, answered.get(hostStep(id)) ?? { no: "gave no answer" }] as const);
    for (const [id, answer] of given) if (!("value" in answer)) return { ...check, always: true, why: usesAlways(id, answer.no) };
    return { ...check, given: Object.fromEntries(given.map(([id, answer]) => [id, JSON.stringify((answer as { readonly value: unknown }).value)])) };
  };
  const checkAction = (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>): Effect.Effect<unknown, unknown, any> => {
    let action = checks.get(check.stepId);
    if (action) return action;
    const step = CI.step<{ readonly check: string; readonly replaced?: string; readonly answer?: CIInternal.Answer }>(check.stepId, function* () {
      const answered = new Map<string, CIInternal.Answer>();
      const already = replacedCommit(options.alreadyReplaced, check.stepId);
      if (already) return { check: check.target, replaced: already };
      for (const before of check.after) {
        const previous = all.get(before);
        const done = previous && (yield* checkAction(previous, all).pipe(Effect.tapError(() => Effect.sync(() =>
          saw(check, { result: "cancelled", why: `${previous.stepId} ${seen.get(previous.stepId)?.result === "cancelled" ? "was cancelled" : "failed"}` }))))) as { readonly replaced?: string; readonly answer?: CIInternal.Answer } | undefined;
        // What it follows is live from a newer commit: this one has nothing of its own to check.
        if (done?.replaced) return { check: check.target, replaced: done.replaced };
        if (done?.answer) answered.set(before, done.answer);
      }
      const asking = withAnswers(check, answered);
      if ((yield* CI.executionMode) !== "plan" && options.reuse && !force) {
        // Its last pass on this branch read nothing this commit changed: no Container, checkout or install.
        const reused = yield* Effect.promise(() => options.reuse!(askedCheck(asking), true).catch(() => false as const));
        if (reused) {
          yield* Effect.logInfo(`${check.stepId}: ${reused === true ? "passed on an earlier commit, inputs unchanged, reused" : `reused from ${reused.commit.slice(0, 7)}: ${reused.why}`}`);
          saw(check, { result: "reused", ...(reused === true ? {} : reused) });
          return { check: check.target };
        }
        if (check.question && (yield* Effect.promise(() => approvedBefore(check, all).catch(() => false)))) {
          yield* Effect.logInfo(`${check.stepId}: ⚡ previously approved: same request, inputs unchanged, reused`);
          saw(check, { result: "reused", why: "previously approved" });
          return { check: check.target };
        }
      }
      if ((yield* CI.executionMode) === "plan") { if (!options.checkout) yield* checkout; return { check: check.target }; }
      const release = Effect.promise(() => options.releaseCheck?.(check.stepId).catch(() => undefined) ?? Promise.resolve());
      return yield* Effect.ensuring(Effect.gen(function* () {
        const repository = options.checkout ?? (yield* checkout);
        // Both go with the check's own command: one of their own takes 0.2 s each.
        const evidence = yield* evidenceFor(true, asking.given);
        const { workspace, first } = yield* installOf(repository, ({ stderr }) => saw(check, installedBy(stderr)), evidence?.write);
        const passed = runGoals(workspace, [check.target], true, check.secrets, { ...asking, later: checksAfter(check, all) }, { evidence, first });
        return yield* (check.answers ? passed.pipe(Effect.andThen(answerIn(repository)), Effect.map(answer => ({ check: check.target, answer }))) : passed.pipe(Effect.as({ check: check.target }))).pipe(
          Effect.tapError(error => Effect.sync(() => {
            if (error instanceof CI.CommandError && ofInstall(error)) return;
            if (error instanceof CI.CommandError && error.exitCode === ownFailureExitCode) ownFailures.add(check.stepId);
            if (error instanceof CI.CommandError && error.exitCode === prerequisiteFailureExitCode) prerequisiteFailures.add(check.stepId);
            // The host's own words for a check it cancelled (branch-supersede.ts).
            const why = error instanceof CI.CommandError && error.exitCode === replacedExitCode ? /^effect-ci: (.*)$/m.exec(error.output?.stderr ?? "")?.[1] : undefined;
            if (why) saw(check, { result: "cancelled", why: why.split(/;|: not run|, cancelled/)[0]!.slice(0, 200) });
          })),
          Effect.catchIf((error): error is CI.CommandError => error instanceof CI.CommandError && error.exitCode === replacedExitCode && options.replaced !== undefined,
            error => Effect.promise(() => options.replaced!(check.stepId).catch(() => undefined)).pipe(
              Effect.flatMap(by => by ? Effect.succeed({ check: check.target, replaced: by }) : Effect.fail(error)))));
      }).pipe(Effect.tapError(error => Effect.sync(() => {
        const no = error instanceof CI.ApprovalError && error.decision === "rejected" ? / was (rejected.*)$/s.exec(error.message)?.[1] ?? "rejected" : undefined;
        if (no) saw(check, { rejected: no });
        else if (seen.get(check.stepId)?.result !== "cancelled") saw(check, { failure: { ...checkFailure(error), target: check.byId ? `--step ${shellQuote(check.target)}` : check.target } });
      }))), release);
    });
    checks.set(check.stepId, action = check.container ? step.pipe(Effect.provide(CI.container(check.container))) : step);
    return action;
  };
  /** `ci ssh`: this check alone, then its machine for whoever asked, once it failed. Its result is the run's. */
  const checkAndOpen = (check: PlannedCheck) => {
    const { say, open } = options.ssh!, ended = (end: Partial<CheckEnd>) => options.ended?.({ check: check.stepId, result: "passed", ...seen.get(check.stepId), ...end });
    const step = CI.step(check.stepId, function* () {
      return yield* Effect.ensuring(Effect.gen(function* () {
        const { workspace, first } = yield* installOf(options.checkout ?? (yield* checkout), ({ stderr }) => saw(check, installedBy(stderr)));
        const { given: _, work: _work, brings: _brings, ...marks } = check;
        const failed = yield* workspace.exec(goalsCommand([check.target], true, false, [], { ...marks, noReceipts: true }),
          { [CIInternal.grantedSecrets]: check.secrets, ...(first ? { [CIInternal.before]: first } : {}) }).pipe(Effect.as(undefined),
          Effect.catchIf((error): error is CI.CommandError => error instanceof CI.CommandError, error => Effect.succeed(error)));
        if (!failed) return ended({});
        if (!ofInstall(failed) && failed.exitCode === approvalExitCode) return yield* refuseSsh(sshRefusal({ ...check, approval: true }, true)!);
        ended({ result: "failed", failure: { ...checkFailure(failed), target: check.target } });
        yield* workspace.exec(writeSshShell, { diagnostic: true });
        const machine = yield* Effect.promise(() => open(check.stepId));
        yield* Effect.promise(() => say({ is: "open", ...machine, shell: sshShell, unset: check.secrets }));
        // It ends when nobody is in it any more, or with its Container.
        yield* workspace.exec(waitForSsh(), { diagnostic: true }).pipe(Effect.ignore);
        yield* Effect.promise(() => say({ is: "closed" }));
        return yield* Effect.fail(failed);
      }), Effect.promise(() => options.releaseCheck?.(check.stepId).catch(() => undefined) ?? Promise.resolve()));
    });
    return check.container ? step.pipe(Effect.provide(CI.container(check.container))) : step;
  };
  /** What the workflow asks for once these checks failed: its code runs again with them failed. */
  const nextChecks = (failed: ReadonlyArray<CIInternal.FailedCheck>) => Effect.gen(function* () {
    const sandboxed = root !== "." || !options.planInIsolate ? undefined
      : yield* Effect.promise(() => options.planInIsolate!(targets, workflow ?? ".agents/ci.ts", undefined, failed).catch(() => ({ refused: "" })));
    const stepId = `plan after ${failed.map(({ id }) => id).join(", ")}`;
    const planned = sandboxed && !("refused" in sandboxed) ? sandboxed.planned : yield* CI.step<unknown>(stepId, () => Effect.ensuring(Effect.gen(function* () {
      const repository = options.checkout ?? (yield* checkout), unInstalled = root === "." ? repository : repository.directory(root);
      const { planIn } = planCommandIn(yield* goalsOf(unInstalled), repository, failed), plan = yield* planIn(unInstalled);
      return splitPlan(plan, options.event) ? plan : yield* planIn(yield* install(repository));
    }), Effect.promise(() => options.releaseCheck?.(stepId).catch(() => undefined) ?? Promise.resolve())));
    const failure = planFailure(planned);
    if (failure !== undefined) return yield* planFailed(failure);
    const next = splitPlan(planned, options.event), looked = (planned as { readonly plan: { readonly plan: { readonly next?: CIInternal.PlanChecks } } }).plan.plan.next?.looked;
    if (looked?.length) return yield* new PlanFailed({ message: looksAt(looked) });
    if (!next || !("checks" in next)) return yield* new PlanFailed({ message: `after ${failed.map(({ id }) => id).join(" and ")} failed, ci.ts ${next && next.made.length ? `makes a step while it runs, so it can't run in a Container of its own: ${next.made.join(", ")}` : "asks for other steps each time it runs, so a host can't tell what comes next"}` });
    return next;
  });
  return {
    workflow: CI.workflow("hosted-ci", function* () {
      const planned = yield* project;
      // No checks: the plan's Container ran the whole workflow, and is done too.
      if (options.checkout && (planned.checkedOut || !planned.checks)) yield* Effect.promise(() => options.releasePlan?.().catch(() => undefined) ?? Promise.resolve());
      const { image } = planned;
      // A run that started before the host was updated keeps its stored plan, which says nothing about what comes after a failure.
      if (planned.checks && !image && !planned.asked && (yield* CI.executionMode) !== "plan")
        return yield* new PlanFailed({ message: "the host was updated while this run was going, and it can't read the plan the older version made: push again" });
      const ask = (checked: ReadonlyArray<string>, replaced: Replaced = {}) => Effect.suspend(() => {
        options.askImage?.({ message: image!, checked, replaced });
        return Effect.fail(new PlanImageRequired({ message: image! }));
      });
      if (options.ssh && (yield* CI.executionMode) !== "plan") {
        const { check: name, yes } = options.ssh, checks = planned.checks ?? [];
        const check = checks.find(({ stepId }) => stepId === name) ?? checks.find(({ target }) => target === name);
        if (!check && image) return yield* ask([]);
        const refused = check ? sshRefusal(check, yes === true)
          : `there is no check ${name}${checks.length ? `. The checks: ${checks.map(({ stepId }) => stepId).join(", ")}` : ""}`;
        if (refused) return yield* refuseSsh(refused);
        return yield* checkAndOpen(check!);
      }
      if (image && !planned.checks) return yield* ask([]);
      if (!planned.checks) return;
      // Those that passed in the run's first image, before it started again in this one.
      const passed = new Set(options.checked), started = new Set<string>(), failed: Array<CIInternal.FailedCheck> = [];
      const planning = (yield* CI.executionMode) === "plan", replaced: Record<string, string> = {}, errors: Array<Cause.Cause<unknown>> = [], stopped: Array<Cause.Cause<unknown>> = [];
      const slots = yield* Semaphore.make(Math.max(1, options.containers ?? defaultRunContainers));
      let next = planned, lost = false;
      const failures = (): RunFailure => ({ ...(options.runUrl ? { run: options.runUrl } : {}), checks: failed.flatMap(({ id }) => {
        const end = seen.get(hostStep(id)) ?? seen.get(id), lines = end?.failure?.lines ?? [];
        return end?.failure ? [{ check: id, error: firstError(lines) ?? lines.at(-1) ?? "", lines }] : [];
      }).slice(0, 10) });
      const runCheck = (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>) => Effect.gen(function* () {
        const exit = yield* Effect.exit(slots.withPermits(1)(checkAction(check, all)));
        const value = Exit.isSuccess(exit) ? exit.value as { readonly replaced?: string } : undefined, own = ownFailures.has(check.stepId);
        // The workflow's code says whether it goes on without it.
        const typed = !value && seen.get(check.stepId)?.result !== "cancelled" && (own || prerequisiteFailures.has(check.stepId)), recovers = typed && (check.recovers === "any" || (check.recovers === "own" && own));
        // Nothing ran in a plan; and one left to a later commit was said by the run's first try.
        if (!planning && !replacedCommit(options.alreadyReplaced, check.stepId)) {
          const { result, ...what } = seen.get(check.stepId) ?? {};
          options.ended?.({ check: check.stepId, result: result ?? (value?.replaced ? "cancelled" : value ? "passed" : "failed"), ...(check.after.length ? { after: check.after } : {}), ...what,
            ...(value?.replaced && !what.why ? { why: `${value.replaced.slice(0, 7)} landed later` } : {}), ...(recovers && !check.fails ? { optional: true as const } : {}),
            ...(what.failure && opensToSsh(check) && (!options.event || ["Push", "MergeQueue"].includes(options.event._tag)) ? { debug: { command: sshCommand(check.stepId) } } : {}) });
        }
        if (value) { passed.add(check.stepId); if (value.replaced) replaced[check.stepId] = value.replaced; return; }
        // What comes first in this image runs again in the next one, where its failure counts.
        if (image && recovers) return;
        // One a newer commit cancelled is the run's error only when nothing failed (superseded.ts).
        (seen.get(check.stepId)?.result === "cancelled" ? stopped : errors).push((exit as Exit.Failure<unknown, unknown>).cause);
        options.planned?.(undefined);
        failed.push({ id: check.id ?? check.stepId, own, ...(typed ? {} : { stuck: true as const }) });
        if (!recovers) {
          lost = true;
          if (check.looks && seen.get(check.stepId)?.result !== "cancelled") yield* Effect.logWarning(looksAt([check.id ?? check.stepId]));
          return;
        }
        const count = failed.length, now = yield* Effect.exit(nextChecks([...failed]));
        if (Exit.isFailure(now)) { errors.unshift(now.cause); next = { ...next, passes: false }; return; }
        // Another failed meanwhile: what comes after both is on its way.
        if (count === failed.length) next = now.value;
        // Shows it as a warning.
        if (!check.fails) yield* CI.optional(checkAction(check, all));
      });
      // Every check runs to its end, as GitHub runs every job: a failed or cancelled
      // check doesn't stop the others (a newer commit's run may be waiting for one).
      const go: Effect.Effect<void, unknown, any> = Effect.suspend(() => {
        const checks = next.checks!.filter(check => !options.checked?.includes(check.stepId)).map(check => ({ ...check, after: check.after.filter(id => !options.checked?.includes(id)), ...(failed.length ? { failed: [...failed], ...(check.failure ? { failures: failures() } : {}) } : {}) }));
        const ready = checks.filter(check => !started.has(check.stepId) && check.after.every(id => passed.has(id)));
        for (const check of ready) started.add(check.stepId);
        const all = new Map(checks.map(check => [check.stepId, check] as const));
        return Effect.forEach(ready, check => runCheck(check, all).pipe(Effect.andThen(go)), { concurrency: "unbounded", discard: true });
      });
      yield* go;
      errors.push(...stopped);
      if (!planning) for (const check of next.checks!) if (!started.has(check.stepId) && !passed.has(check.stepId)) {
        const before = check.after.find(id => !passed.has(id));
        options.ended?.({ check: check.stepId, result: "cancelled", why: before && failed.some(({ id }) => hostStep(id) === before) ? `${before} failed` : `${before} was cancelled` });
      }
      if (image) {
        if (errors.length) return yield* Effect.failCause(errors[0]!);
        return yield* ask(next.checks!.filter(check => !check.answers).map(check => check.stepId).filter(stepId => passed.has(stepId) && !replacedCommit(replaced, stepId)), replaced);
      }
      if (!planning) {
        if (lost || !next.passes || next.checks!.some(({ stepId }) => !passed.has(stepId))) return yield* errors.length ? Effect.failCause(errors[0]!) : planFailed("its workflow doesn't pass");
        const other = [...started].find(id => !next.asked!.includes(id));
        if (other) return yield* new PlanFailed({ message: `ci.ts asked for "${other}" and, with the same results, a second time didn't: it can't depend on the time, or on chance` });
      }
      options.onReplaced?.(replaced);
    }),
  };
}
