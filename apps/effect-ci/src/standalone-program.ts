import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import type { TrustedEvidence } from "@effect-ci/ci/input-evidence-match";
import { nodeUnavailableExit, projectNodeHome } from "@effect-ci/ci/project-node";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import { checkFailure, type CheckFailure } from "./check-failure.ts";
import { buildCommand, pushCommand, type IdentifiedImage } from "./host-images.ts";
import { linkFollowerSource } from "../../../packages/cloudflare/src/trace-links.ts";

// Outside the checkout, so it never changes a traced directory listing.
const trustedEvidencePath = "/tmp/effect-ci-trusted-evidence.json";
// Where the run's CLI reports its own passing checks: inside `.git`, which no traced
// directory listing includes, and which a workspace snapshot carries to the host.
const hostEvidenceFile = ".git/effect-ci-host-evidence.jsonl";
/** The CLI's `CI_APPROVAL_UNAVAILABLE` exit (ExitCode.approval). */
const approvalExitCode = 4;
/** The CLI's exit code when the step it was asked for failed itself, and not what it needs. */
const { own: ownFailureExitCode, prerequisite: prerequisiteFailureExitCode, shared: sharedStateExitCode } = CIInternal.checkExit;
const maxApprovals = 16;
const text = (value: unknown, limit: number) => typeof value === "string" && value.trim() !== "" ? value.slice(0, limit) : undefined;

interface WorkspaceApprovalRequest {
  readonly stepId: string;
  readonly title: string;
  readonly summary: string;
  readonly approveLabel?: string;
  readonly rejectLabel?: string;
  /** The request's hash (every field): the decision is bound to it. */
  readonly key: string;
}

/** A step the approver approved, and the request they were shown. */
export interface HostApproval { readonly stepId: string; readonly key: string }

/** The rerun's variables: each approved step, bound to the request its approver saw. */
export const approvalVariables = (approved: ReadonlyArray<HostApproval>): ReadonlyArray<string> =>
  approved.flatMap(({ stepId, key }) => [`${CIInternal.approvalEnvironmentName(stepId)}=true`,
    `${CIInternal.approvedRequestEnvironmentName(stepId)}=${key}`]);

/** A request the rerun reported after `approved`: a new one to ask, or the end of the run. A step
 * asked again with another request (its upstream ran again and changed what it asks) is asked
 * again: the approver never saw that one. The same request again means the CLI can't use the
 * decision, so the run fails rather than loop. */
export const nextApproval = (approved: ReadonlyArray<HostApproval>, request: Pick<WorkspaceApprovalRequest, "stepId" | "key">,
  limit = maxApprovals): ReadonlyArray<HostApproval> | undefined => {
  if (approved.length >= limit) return undefined;
  const earlier = approved.find(entry => entry.stepId === request.stepId);
  if (earlier?.key === request.key) return undefined;
  return [...approved.filter(entry => entry !== earlier), { stepId: request.stepId, key: request.key }];
};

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
    const approveLabel = text(value.approveLabel, 64), rejectLabel = text(value.rejectLabel, 64);
    return { stepId, title, summary, ...(approveLabel ? { approveLabel } : {}), ...(rejectLabel ? { rejectLabel } : {}), key };
  } catch { return undefined; }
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

/** Root provisioning on each fresh image start (snapshot restores already carry
 * it). Every step is skipped when the image already has it, so a BYO Dockerfile
 * can preinstall any of them to start faster. The Effect CI runtime is the
 * published CLI at this host's version: the same `effect-ci run`. */
export const standaloneSetup = (cliVersion: string) => [
  "set -eu",
  imageNeeds,
  // The second list is what ubuntu-latest has, the slim image lacks, and many projects use (14 MB): pnpm 11
  // can't start without libatomic. An image without apt keeps what it has.
  "m=; for t in git curl python3; do command -v $t >/dev/null || m=1; done",
  "if command -v apt-get >/dev/null; then for t in jq ps ssh unzip xz zip zstd; do command -v $t >/dev/null || m=1; done; ldconfig -p | grep -q 'libatomic\\.so\\.1' || m=1; fi",
  "if [ -n \"$m\" ]; then " +
    "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "bash ca-certificates curl git python3 jq libatomic1 openssh-client procps unzip xz-utils zip zstd >/dev/null && rm -rf /var/lib/apt/lists/*; fi",
  // No sudo: Cloudflare runs containers with no_new_privs, so sudo can never become root there.
  // A baked image's CLI is used only when it is this host's version.
  // Most releases change only the CLI's own package: that is swapped, and its ~400 MB of dependencies stay.
  `${cliVersion === "latest" ? "command -v effect-ci >/dev/null" : `[ "$(effect-ci --version 2>/dev/null)" = '${cliVersion}' ] || ${swapCli(cliVersion)}`} || ${installCli(cliVersion)}`,
  // The CLI's optional peers for local project checks (workerd via Miniflare). A
  // project-installed CLI gets them from the project; the host's global CLI resolves
  // them as global siblings. Pinned to packages/cloudflare-dynamic-worker's versions.
  `[ -d "$(npm root --global)/miniflare" ] || npm install --global --no-fund --no-audit --loglevel=error ${localIsolatePeers.join(" ")}`,
  "command -v pnpm >/dev/null || npm install --global --no-fund --no-audit --loglevel=error pnpm@12.8.1",
  // The CLI's Linux tracer: the host traces each check's reads to supersede it by inputs.
  "t=\"$(npm root --global)/effect-ci/trace/linux-x64/effect-ci-trace\"; [ -x /usr/local/bin/effect-ci-trace ] || [ ! -x \"$t\" ] || ln -sf \"$t\" /usr/local/bin/effect-ci-trace",
  // CI.Toolchain.node and CI.Toolchain.mise run Mise: the release Dockerfile.standalone
  // and local recipes pin, checked against its published SHA-256. Containers are linux/amd64.
  "command -v mise >/dev/null || { curl -fsSL -o /tmp/mise https://github.com/jdx/mise/releases/download/v2026.9.11/mise-v2026.9.11-linux-x64 && " +
    "echo '6e39ee1ffa926a1f64814efbf1d26c3f617255e2a6ba6152e3c8a5135fa5a35f  /tmp/mise' | sha256sum -c --quiet - && " +
    "install -m 755 /tmp/mise /usr/local/bin/mise && rm /tmp/mise; }",
  "mkdir -p /workspace && chown node:node /workspace",
  // As actions/checkout does on ubuntu-latest: git in a check trusts the checkout,
  // whoever owns it (a test's `git show` failed with "dubious ownership").
  "git config --system --get-all safe.directory | grep -qx '\\*' || git config --system --add safe.directory '*'",
  // The installed vp hands `vp run` to each project's own vite-plus.
  "if [ ! -x /home/node/.vite-plus/bin/vp ]; then curl -fsSL -o /tmp/install-vp.sh https://vite.plus && " +
    "su node -s /bin/sh -c 'HOME=/home/node CI=1 VP_VERSION=1.6.0 VP_HOME=/home/node/.vite-plus VP_NODE_MANAGER=no VP_PM_MANAGER=no bash /tmp/install-vp.sh >/dev/null' && " +
    "rm /tmp/install-vp.sh; fi",
  "ln -sf /home/node/.vite-plus/bin/vp /usr/local/bin/vp",
].join("\n");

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
 * that really runs out is OOM-killed (137, the "set memory" hint), never refused an address. */
export const overcommitPath = "/proc/sys/vm/overcommit_memory"
export const startOvercommit = `[ "$(cat ${overcommitPath} 2>/dev/null)" = 1 ] || echo 1 2>/dev/null > ${overcommitPath} || true`

/** The self-host: the managed image (or a BYO image) provisioned at start.
 * Project commands run as `node` (uid 1000), never as the provisioning root. */
export const selfHostContainerOptions = (image: string = managedImage, cliVersion = "latest") => ({
  ...standaloneContainerOptions,
  image,
  user: "node",
  setupCommand: standaloneSetup(cliVersion),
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

/** `command` builds `effect-ci/<image>` from the run's checkout; then the push, as `tag`. */
export function buildAndPush(image: string, command: string, tag = image) {
  const checkout = CI.step("checkout", function* () {
    const source = yield* CI.Source;
    return yield* source.checkout();
  });
  const build = CI.step(`build ${image}`, function* () {
    const repository = yield* checkout;
    return yield* repository.exec(command, { [CIInternal.uncached]: true });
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

/** One check the host forks: a project action, with the checks it must wait for. */
export interface PlannedCheck {
  /** What `effect-ci run <target>` selects: the step's export name, or its id (`--step`) when it has none. */
  readonly target: string;
  /** `target` is an id. */
  readonly byId?: true;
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
  /** When it fails, the workflow looks at why, which a host can't tell it: nothing goes on. */
  readonly looks?: true;
  /** Steps only its Container runs, and the workflow asks for: it fails with them (`--needs`). */
  readonly needs?: ReadonlyArray<string>;
  /** Steps with secrets whose text it takes: only it gets that, and no earlier pass stands in for it, nor for the check that gave it. */
  readonly takes?: ReadonlyArray<string>;
  /** The workflow makes it as it runs, so it holds what earlier steps returned: `before` are those. */
  readonly made?: true;
  readonly before?: ReadonlyArray<string>;
  /** A command it runs can't run under a tracer (`trace: false`), so the host runs it untraced. */
  readonly untraced?: true;
  /** It runs a `CI.always` step, prerequisites included: no earlier pass stands in for it. */
  readonly always?: true;
  /** The secrets its steps declare, prerequisites included: the host grants its `effect-ci run`
   * these and no others, and nothing else in its Container any. */
  readonly secrets: ReadonlyArray<string>;
  /** The most `memory` any of its steps asks for, prerequisites included: its Container's size. */
  readonly memory?: CI.StepOptions["memory"];
}

/** What a check's command says about it, for the branch's records (branch-supersede.ts). */
type CheckMarks = Partial<Pick<PlannedCheck, "stepId" | "untraced" | "always" | "byId" | "followed" | "needs" | "made" | "before" | "takes">> & {
  /** The run's steps that ended: the workflow may ask for a step without an export only then, or make it with what they returned. */
  readonly ended?: ReadonlyArray<CIInternal.EndedStep>;
};

interface PlanNodeShape {
  readonly id: string;
  readonly target?: unknown;
  readonly inline?: boolean;
  readonly always?: boolean;
  readonly rollbackFor?: string;
  readonly condition?: CI.Condition;
  readonly unused?: boolean;
  readonly kind?: string;
  readonly made?: boolean;
  readonly sets?: string;
  readonly commands?: ReadonlyArray<{ readonly trace?: false }>;
  /** The secrets its body declares (CI.secret, CI.env), by name. */
  readonly secrets?: ReadonlyArray<string>;
  readonly options?: { readonly memory?: unknown };
}

/** The most memory `ids` ask for: one Container runs them all. A malformed value asks for none. */
const largestMemory = (nodes: ReadonlyMap<string, PlanNodeShape>, ids: Iterable<string>): CI.StepOptions["memory"] | undefined => {
  let largest: number | undefined;
  for (const id of ids) {
    const memory = nodes.get(id)?.options?.memory;
    const mib = (() => { try { return CIInternal.memoryMib(memory as CI.StepOptions["memory"]); } catch { return undefined; } })();
    if (mib !== undefined && (largest === undefined || mib > largest)) largest = mib;
  }
  return largest === undefined ? undefined : `${largest / 1024} GiB`;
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

/** In a project's dependency image (dependency-image.ts): the key it was installed for, and the
 * commands that run the project's own install scripts from its checkout. */
export const dependencyMarker = "/workspace/.effect-ci-dependencies";
/** The exit status of those commands when the check must install after all. */
export const needsInstall = 75;
export const dependencyScripts = "/workspace/.effect-ci-project-scripts";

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
  // `dependencyScripts` ran to its end and asks for an install after it.
  `    if [ $c -eq 0 ] || [ $c -eq ${needsInstall} ] || [ $c -eq ${nodeUnavailableExit} ]; then`,
  // On Linux the tracer ended everything it left. Elsewhere that may still write, and its trace is over.
  "      [ -d /proc/self ] || ! ps -Ewwax -o command= | grep -F \"EFFECT_CI_INSTALL=$o\" | grep -qv 'grep -F' || touch $o/running",
  "      return $c",
  "    fi",
  // The tracer was killed, or couldn't end all the install left: that could change the next try's record.
  "    if [ $c -ge 127 ]; then echo \"the install ended with $c while it was traced: not run again, as something it started may still run\" >&2; return $c; fi",
  // It failed, or can't run under a tracer (a script starts its own): as the project runs it.
  "    rm -f $o/trace.json; echo 'the install failed while it was traced: running it again without the tracer' >&2",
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
for (const entry of execFileSync("git", ["-C", root, "ls-files", "--others", "--directory"], { encoding: "utf8", maxBuffer: 2 ** 28 }).split("\\n")) if (/(^|\\/)node_modules\\/$/.test(entry))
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

/** Deletes what was installed, never what the project committed under a node_modules: fixtures, or a package of its own. */
const dropInstalled = "git clean -ffdxq -- ':(glob)**/node_modules/**'";

/** From here on, `node` is the one the project names. What it reads for that counts as read by the install. Dependencies
 * already here that another Node.js installed go: their native addons may not load in this one. */
const chooseNode = (folder: string) => [
  "own=$(command -v node)", findProjectNode, "r=; if [ -f \"$p\" ]; then",
  `  traced "node '$p' '$(git rev-parse --show-toplevel)' '$PWD/${folder}' ${projectNodeHome}" >&2 || exit $?`,
  `  v=$("$own" --version); ${useProjectNode}`,
  `  if [ "$(node --version)" != "$(cat ${installedNode} 2>/dev/null || echo $v)" ]; then`,
  // Without its marker, node_modules isn't the image's: a committed file can keep the folder there.
  `    ${dropInstalled}; rm -f ${dependencyMarker}; r="its image has another Node.js"`,
  "  fi",
  `  node --version > ${installedNode}`,
  "else echo \"node: $(node --version), the host's: this effect-ci can't choose another\" >&2; fi",
].join("\n");

/** `install`, unless the check's Container is its project's dependency image (dependency-image.ts).
 * Nothing else stands in for an install: its scripts may read any file of the checkout, so only an
 * image whose build saw just what its key covers can be known to hold the same result. */
export const projectInstall = (install: string, folder = ".") => ["# effect-ci install", "(",
  // Outside the host's Linux workspace (a local run) it is the install alone.
  `[ -d /workspace ] && command -v sha256sum >/dev/null || { ${install}; exit $?; }`,
  "export CI=true",
  traceInstall,
  // Bun's own reads escape the tracer.
  ...(install.startsWith("bun ") ? ["echo \"what the project's install reads isn't known: Bun's can't be traced\" > $t/untraced"] : []),
  "describe() {", describeInstall, "}",
  chooseNode(folder),
  // The host computed this commit's key and started its image: nothing to install. The project's own
  // scripts read its source, so they run on this checkout, never from the image.
  `if [ -n "\${EFFECT_CI_DEPENDENCY_KEY:-}" ]; then`,
  `  if [ -d node_modules ] && [ "$(cat ${dependencyMarker} 2>/dev/null)" = "$EFFECT_CI_DEPENDENCY_KEY" ]; then`,
  `    s=$(date +%s%3N); traced "sh ${dependencyScripts}" >&2; r=$?`,
  "    [ $r -ne 0 ] || { echo \"dependencies: from the project's image, no install ($(( $(date +%s%3N) - s )) ms for its own scripts)\" >&2; describe; exit 0; }",
  `    [ $r -eq ${needsInstall} ] || exit $r`,
  "    EFFECT_CI_DEPENDENCY_REASON=\"an install script built a program that an install links\"",
  // pnpm 11 links it only in an install that starts from nothing.
  `    ${dropInstalled}`,
  "  else EFFECT_CI_DEPENDENCY_REASON=\"${r:-the project's image didn't start}\"; fi",
  "fi",
  "echo \"dependencies: installing here: \${EFFECT_CI_DEPENDENCY_REASON:-this run has no project image}\" >&2",
  "s=$(date +%s%3N)",
  `traced '${install.replaceAll("'", "'\\''")}' || exit $?`,
  "describe",
  "echo \"installed in $(( $(date +%s%3N) - s )) ms\" >&2",
  ")"].join("\n");

/** The host's own steps: they run in the run's own Container, never a check's. */
export const hostSteps: ReadonlySet<string> = new Set(["checkout", "project workflow", "planned checks"]);
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const targetName = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/;

/** Runs in the project's Container after install (`R` is the CLI, `GOALS` and `FLAGS`
 * the run's): the project's plan (`effect-ci plan --format=json`). */
export const planScript = `import { exec } from "node:child_process"
exec(process.env.R + " plan " + process.env.GOALS + " " + process.env.FLAGS + " --format=json", { maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => {
  let plan
  try { plan = JSON.parse(stdout) } catch {}
  process.stdout.write(JSON.stringify({ plan }))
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
export interface NextChecks { readonly checks: ReadonlyArray<PlannedCheck>; readonly passes: boolean; readonly asked: ReadonlyArray<string>;
  /** What each step may return, as planned; and why the code failed here, when what they really return may change that. */
  readonly values?: StepValues; readonly unclear?: string;
  /** Of the code itself, as its steps' own processes see it (packages/ci plan-checks.ts); and whether a step declares a secret. */
  readonly order?: string; readonly secrets?: true }
/** What steps returned, by the project's own ids. */
export type StepValues = Readonly<Record<string, CIInternal.Given>>;
/** A workflow that can't be split: the steps it makes as it runs, and whether one step runs all the others. */
interface Whole { readonly made: ReadonlyArray<string>; readonly sets: ReadonlyArray<string>; readonly unknown: ReadonlyArray<string>; readonly varies: boolean; readonly alone: boolean }
export const splitPlan = (planned: unknown, event?: CI.Event): NextChecks | Whole | undefined => {
  const plan = (planned as { readonly plan?: { readonly plan?: { readonly nodes?: unknown; readonly next?: CIInternal.PlanChecks } } } | undefined)?.plan?.plan;
  if (planFailure(planned) !== undefined || !Array.isArray(plan?.nodes) || !Array.isArray(plan.next?.checks)) return undefined;
  const byId = new Map((plan.nodes as ReadonlyArray<PlanNodeShape>).map(node => [node.id, node] as const)), { checks: next, passes, asked, values, unclear, order } = plan.next;
  const targetOf = (id: string) => { const target = byId.get(id)?.target; return typeof target === "string" && targetName.test(target) ? target : undefined; };
  const made = next.filter(({ id }) => !targetOf(id) && byId.get(id)?.inline === true).map(({ id }) => id);
  const unknown = plan.next.unknown ?? [];
  const varies = plan.next!.varies === true;
  // What a step sets, only its own Container sees: the code that decides by it runs elsewhere.
  const sets = [...byId.values()].filter(node => node.sets && !node.rollbackFor && !isSkipped(node, event)).map(({ id }) => id);
  if (varies || made.length || unknown.length || sets.length || (!next.length && !asked.length)) {
    const steps = [...byId.values()].filter(node => !node.rollbackFor && !isSkipped(node, event)).map(({ id }) => id);
    // One step that runs all the others holds what it would as a check of its own.
    return { made, sets, unknown, varies, alone: !varies && !unknown.length && next.some(({ runs }) => steps.every(id => runs.includes(id))) };
  }
  const taken = new Set(next.flatMap(({ takes = [] }) => takes));
  const before = (id: string, all = new Set<string>()): ReadonlySet<string> => {
    for (const other of next.find(check => check.id === id)?.after ?? []) if (!all.has(other)) before(other, all.add(other));
    return all;
  };
  const checks = next.map(({ id, after, runs, recovers, looks, needs, takes }): PlannedCheck => ({
    // By its id, the CLI finds what it needs in the workflow too.
    target: needs ? id : targetOf(id) ?? id, ...(targetOf(id) && !needs ? {} : { byId: true as const }), id, stepId: hostStep(id), after: after.map(hostStep), ...(recovers ? { recovers } : {}), ...(looks ? { looks } : {}), ...(needs ? { needs } : {}), ...(takes ? { takes } : {}),
    ...([id, ...needs ?? []].some(each => byId.get(each)?.made) ? { made: true as const, before: [...before(id)].flatMap(other => [other, ...next.find(check => check.id === other)?.runs ?? []]) } : {}),
    // Its whole run (prerequisites included) is one traced process on the host, and fspy can't
    // trace inside a trace: one `trace: false` command makes the check untraced.
    ...(runs.some((node: string) => byId.get(node)?.commands?.some(command => command?.trace === false)) ? { untraced: true as const } : {}),
    ...(runs.some((node: string) => byId.get(node)?.always === true || taken.has(node)) || takes ? { always: true as const } : {}), secrets: declaredSecrets(byId, runs),
    ...(largestMemory(byId, runs) ? { memory: largestMemory(byId, runs) } : {}) }));
  return { passes, asked: asked.map(hostStep), ...(values ? { values } : {}), ...(unclear === undefined ? {} : { unclear }), ...(order === undefined ? {} : { order }), ...(planSecrets(planned, event).length ? { secrets: true as const } : {}), checks: checks.map(check => checks.some(other => other.after.includes(check.stepId) || (other !== check && other.recovers)) ? { ...check, followed: true as const } : check) };
};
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
export interface ImageAsk { readonly message: string; readonly checked: ReadonlyArray<string>; readonly replaced: Replaced; readonly gave?: ReadonlyArray<CIInternal.EndedStep> }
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
const goesBy = (unknown: ReadonlyArray<string>) => `ci.ts itself goes by ${unknown.join(" and ")}, which a host can't tell it. Look at that inside the step, and return true or false: ` +
  'const changed = yield* build; if (changed) yield* approve';
const quoted = (names: ReadonlyArray<string>) => names.map(name => `"${name}"`).join(", ").replace(/, ([^,]*)$/, " and $1");
/** A workflow that can't be split runs in one Container, where every step could read every secret another declares, the
 * deploy token too. So it doesn't run: the message names the steps, and what to change. */
export const sharedSecrets = (planned: unknown, event?: CI.Event): PlanFailed | undefined => {
  const split = splitPlan(planned, event), secrets = planSecrets(planned, event);
  // Another version made it. Running it whole would be a guess.
  if (!split) return new PlanFailed({ message: "no check ran: this host can't read the workflow's plan. Update the host: ci setup" });
  if (!secrets.length || "checks" in split || split.alone) return undefined;
  const nodes = (planned as { readonly plan: { readonly plan: { readonly nodes: ReadonlyArray<PlanNodeShape> } } }).plan.plan.nodes;
  const holders = nodes.filter(node => !isSkipped(node, event) && node.secrets?.length).map(({ id }) => id);
  const { made, sets, unknown, varies } = split;
  const why = sets.length ? `The step ${quoted(sets.slice(0, 1))} sets ${nodes.find(({ id }) => id === sets[0])!.sets}, which it didn't make, and only the Container it runs in sees that. Set it and use it inside one step: ` +
      'export const release = CI.step("release", function* () { let changed = false; …; if (changed) yield* approve; yield* deploy })'
    : unknown.length ? goesBy(unknown)
    : varies ? "Run a second time, the workflow asks for other steps, or it takes too long, so a host can't tell what comes first. Keep nothing between runs at the top of ci.ts, and race no steps: do that inside a step"
    : !made.length ? "This host can't tell which of the workflow's steps run for this event"
    : `The workflow makes ${quoted(made)} while it runs, so ${made.length > 1 ? "they" : "it"} can't run in a Container of ${made.length > 1 ? "their" : "its"} own. ` +
      `Make ${made.length > 1 ? "each" : "it"} at the top of ci.ts and export it: export const ${identifier(made[0]!)} = CI.step(${JSON.stringify(made[0]!)}, …)`;
  return new PlanFailed({ message: `no check ran: they would share one Container, where each could read what ${quoted(holders)} declare${holders.length > 1 ? "" : "s"} (${secrets.join(", ")}). ${why}` });
};
const identifier = (id: string) => id.replace(/[^a-zA-Z0-9]+(.)?/g, (_, next: string | undefined) => next?.toUpperCase() ?? "").replace(/^(?![a-zA-Z])/, "step");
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

/** A check's exact command, as the host runs it, and its folder: what `reuse` looks up. */
export interface CheckCommand {
  readonly stepId: string;
  readonly command: string;
  readonly cwd: string;
  /** The secrets its command is granted, by name. */
  readonly secrets: ReadonlyArray<string>;
}

/** How one check ended, as the host saw it. For people only: nothing is decided from it. */
export interface CheckEnd {
  readonly check: string;
  /** `cancelled`: a newer commit has it, or a check it follows failed. */
  readonly result: "passed" | "failed" | "reused" | "cancelled";
  /** A failure that doesn't fail the run (`CI.optional`). */
  readonly optional?: true;
  /** Its Container had the project's dependencies, or installed them. */
  readonly dependencies?: "ready" | "installed";
  /** Why it was cancelled, or why it installed. */
  readonly why?: string;
  /** How it failed, and the target that runs it (`ci run <target>`). */
  readonly failure?: CheckFailure & { readonly target: string };
}

/** Whether a check installed, and why, from what `projectInstall` printed. */
export const installedBy = (printed: string): Pick<CheckEnd, "dependencies" | "why"> => {
  const [, ready, why] = /^dependencies: (?:(from the project's image)|installing here: ([^;\n]*))/m.exec(printed) ?? [];
  return ready ? { dependencies: "ready" } : { dependencies: "installed", ...(why ? { why: why.trim().slice(0, 200) } : {}) };
};

/** A check its host cancelled for a newer commit: `supersededExitCode` in packages/cloudflare. */
const replacedExitCode = 130;

/** Whether an earlier pass counts, and what its steps returned. */
export type Passed = boolean | { readonly gave?: CIInternal.StepsGave };
export interface StandaloneOptions {
  /** The event the project sees: planned checks whose `CI.when` it fails are not forked. */
  readonly event?: CI.Event;
  /** Run each check in its own Container, up to this many at once. */
  readonly containers?: number;
  /** Deletes an approval checkpoint once its run no longer needs it. Undefined: the
   * platform's 30-day snapshot TTL removes it. Never throws. */
  readonly releaseCheckpoint?: (handle: CI.WorkspaceCheckpointHandle) => Promise<void>;
  /** Whether an earlier run's pass of exactly this check command counts for this commit (its
   * reads unchanged), asked before the check's Container is prepared: a reused check starts none. */
  readonly reuse?: (check: CheckCommand) => Promise<Passed>;
  /** Whether the check's last approved pass counts for this commit: `command` is its command once this
   * same request is approved, `asked` the one that just stopped to ask. `sameCommit`: only a pass of this very commit does. */
  readonly approved?: (check: CheckCommand & { readonly asked: string; readonly sameCommit: boolean }) => Promise<Passed>;
  /** The commit that landed later and already passed this check, when the host left it to that one: asked
   * of the host's own records, never of the check's output. */
  readonly replaced?: (stepId: string) => Promise<string | undefined>;
  /** Called once for each check as it ends. Never throws. */
  readonly ended?: (end: CheckEnd) => void;
  /** Frees a check's Container once its step ends, passed, failed or cancelled: nothing reads it
   * after its last command, and it is billed until it stops. Undefined: it stops on its own once
   * its Object goes idle (~26 s). Never throws. */
  readonly releaseCheck?: (stepId: string) => Promise<void>;
  /** The commit as each check checks it out, in its own Container: the run needs no checkout of its
   * own unless its plan falls back to a Container. Undefined: checks share the run's checkout. */
  readonly checkout?: CI.Workspace;
  /** The checks that passed before the run started again in its CI.image (`ImageAsk.checked`): they don't run again. */
  readonly checked?: ReadonlyArray<string>;
  /** What those returned (`ImageAsk.gave`). */
  readonly gave?: ReadonlyArray<CIInternal.EndedStep>;
  /** Forgets the texts these steps gave others: the run is over. */
  readonly forget?: (stepIds: ReadonlyArray<string>) => Promise<void>;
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
   * `ended`: the steps that ended, for what comes next. */
  readonly planInIsolate?: ((goals: ReadonlyArray<string>, workflowPath: string, image?: string, ended?: ReadonlyArray<CIInternal.EndedStep>) => Promise<SandboxPlan | { readonly refused: string }>) | undefined;
}

export interface SandboxPlan {
  /** `planned.imaged`: the steps that ask for another image, when only some steps do. */
  readonly planned: unknown;
  readonly reads: ReadonlyArray<string>;
  readonly dirs: ReadonlyArray<string>;
  /** The goals it planned: the run's, or an empty ci.ts's usual scripts. */
  readonly goals: ReadonlyArray<string>;
}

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
  /** The project's dependencies, installed from its lockfile, in this action's Container. */
  const install = (repository: CI.Workspace, printed?: (output: { readonly stderr: string }) => void) => Effect.gen(function* () {
    const shown = { [CIInternal.uncached]: true, ...(printed ? { [CIInternal.commandPrinted]: printed } : {}) } as const;
    const workspace = root === "." ? repository : repository.directory(root);
    const packageJson = yield* workspace.readFile("package.json");
    const own = packageJson === undefined ? undefined : yield* CI.packageManagerOf(workspace).pipe(Effect.orElseSucceed(() => undefined));
    if (own) return yield* workspace.exec(projectInstall(CI.lockedInstall[own]), shown);
    if (root === "." && packageJson !== undefined) return yield* workspace.exec(projectInstall(CI.lockedInstall[yield* CI.packageManagerOf(workspace)]), shown);
    // A subdirectory without its own lockfile installs from the repository root's
    // lockfile, as a root `pnpm install` on ubuntu-latest would give it. pnpm narrows
    // that to the project's workspace closure (`{dir}...`; a bare `./dir...` path
    // selector drops the dependencies) plus the root's own dependencies, which it
    // always links. A directory with no package.json resolves modules through the
    // root, so it gets the root's closure.
    if (root === "." || (yield* repository.readFile("package.json")) === undefined) return workspace;
    const manager = yield* CI.packageManagerOf(repository).pipe(Effect.orElseSucceed(() => undefined));
    if (!manager) return workspace;
    yield* repository.exec(projectInstall(manager !== "pnpm" ? CI.lockedInstall[manager]
      : `pnpm install --frozen-lockfile --filter '{${packageJson === undefined ? "." : `./${root}`}}...'`, root), shown);
    return workspace;
  });
  // A push without an authored workflow runs the project's usual CI scripts.
  // `effect-ci run <script>` leaves an empty .agents/ci.ts discovery marker, which
  // is easy to commit; it authors nothing, so it still means "the usual scripts".
  const goalsOf = (workspace: CI.Workspace) => Effect.gen(function* () {
    if (targets.length || workflow) return targets;
    const text = yield* workspace.readFile(".agents/ci.ts");
    if (typeof text === "string" && text.trim() !== "") return targets;
    const manifest = yield* workspace.readFile("package.json");
    const scripts = manifest === undefined ? {} : (JSON.parse(manifest) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return ["check", "lint", "test", "build"].filter(name => typeof scripts[name] === "string");
  });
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
  const reporting = report !== undefined && !targets.length;
  const evidenceFile = root === "." ? hostEvidenceFile : `${root.split("/").map(() => "..").join("/")}/${hostEvidenceFile}`;

  // Approved gates answer only their own step (EFFECT_CI_APPROVAL_<STEP>=true), bound to its request.
  // A check's first line names it: the branch coordinator labels its decisions with it.
  const goalsCommand = (goals: ReadonlyArray<string>, check: boolean, named: boolean, approved: ReadonlyArray<HostApproval>,
    marks: CheckMarks = {}) =>
    // A step without an export runs by its id, out of what this run was asked for.
    [...(check ? [`# effect-ci run ${marks.byId ? `--step ${JSON.stringify(goals[0])}` : goals.join(" ")}\n`] : []), ...cli,
      // In another image than the host chose, nothing is reused and nothing it proves is recorded.
      `[ ! -e ${CIInternal.otherImageFile} ] || unset VP_REMOTE_CACHE_URL VP_REMOTE_CACHE;`,
      // An approval of a scheduled run never counts for a push: the step may do something else there.
      ...(approved.length && options.event && options.event._tag !== "Push" ? [`: ${options.event._tag};`] : []),
      ...(reporting ? [`rm -f ${evidenceFile};`, `EFFECT_CI_HOST_EVIDENCE="$([ -e ${CIInternal.otherImageFile} ] || echo "$PWD/${evidenceFile}")"`] : []),
      ...(named ? [`EFFECT_CI_TRUSTED_EVIDENCE="$([ -e ${CIInternal.otherImageFile} ] || echo ${trustedEvidencePath})"`] : []),
      ...(check ? [checkRunMarker] : []),
      ...(marks.untraced ? [CIInternal.untracedCheckMarker] : []), ...(marks.always ? [CIInternal.alwaysCheckMarker] : []),
      "EFFECT_CI_HOSTED_APPROVALS=1 EFFECT_CI_HOST_WORKSPACE=1 EFFECT_CI_INSTALL_TRACE=/workspace/.effect-ci-install.json",
      ...approvalVariables(approved),
      // One the workflow makes as it runs is another command with other values.
      ...(marks.byId && goneBy(marks).length ? [`EFFECT_CI_ENDED_CHECKS=${shellQuote(JSON.stringify(goneBy(marks)))}`] : []),
      "$r run", ...(marks.byId ? [...targets, `--step=${shellQuote(goals[0]!)}`] : goals), ...(marks.needs ?? []).map(id => `--needs=${shellQuote(id)}`), ...flags,
      "--format=text"].join(" ");

  const goneBy = ({ ended = [], made, before = [] }: CheckMarks) => ended.filter(step => !("given" in step) || (made && before.includes(step.id))).sort((a, b) => a.id < b.id ? -1 : 1);

  /** The folder a check's command runs in. */
  const checkDirectory = root === "." ? checkoutDirectory : `${checkoutDirectory}/${root}`;
  /** Run `goals` with the CLI in `workspace`, answering approvals, and report its passing checks.
   * Its one `effect-ci run` command is granted `secrets`: the host gives it those and no others. */
  const runGoals = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean, secrets: ReadonlyArray<string>, marks: CheckMarks = {}, heard: (gave: CIInternal.StepsGave) => void = () => {}) => {
    // Approval checkpoints this call took: released when it ends, whether the step was
    // approved and ran, was rejected, or failed. The container may resume from one until then.
    const held: Array<CI.WorkspaceCheckpointHandle> = [];
    const release = Effect.promise(async () => {
      for (const handle of held.splice(0)) await options.releaseCheckpoint?.(handle).catch(() => undefined);
    });
    return Effect.ensuring(runGoalsHolding(workspace, goals, check, held, secrets, marks, heard), release);
  };
  const runGoalsHolding = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean,
    held: Array<CI.WorkspaceCheckpointHandle>, secrets: ReadonlyArray<string>, marks: CheckMarks, heard: (gave: CIInternal.StepsGave) => void) => Effect.gen(function* () {
    // Evidence from receipts this host signed and verified. The CLI reads it once at
    // startup, before any project module, and reuses a check only when
    // this checkout still has every input it names. A check's command is the same on
    // every commit (its supersede key), so it always names the file.
    const evidence = trusted && (force ? [] : yield* Effect.promise(trusted));
    const body = JSON.stringify(evidence ?? []);
    if (body.includes("EFFECT_CI_EOF")) throw new Error("Unexpected evidence");
    const named = evidence !== undefined && (check || evidence.length > 0);
    const writeEvidence = (target: CI.Workspace) => named
      ? target.exec(`cat > ${trustedEvidencePath} <<'EFFECT_CI_EOF'\n${body}\nEFFECT_CI_EOF`, { diagnostic: true })
      : Effect.succeed(target);
    yield* writeEvidence(workspace);
    const command = (approved: ReadonlyArray<HostApproval>) => goalsCommand(goals, check, named, approved, marks);
    // The project's workflow asked CI.Approval, which the workspace CLI cannot
    // answer. The host asks its own approval (the run's event stream, so
    // `effect-ci push` can prompt; the approval route; Slack), like a GitHub
    // environment gate. The workspace is checkpointed so no container is held
    // while it waits, and restored to run again with that one step approved.
    // Rejection fails the run.
    const attempt = (target: CI.Workspace, approved: ReadonlyArray<HostApproval>): Effect.Effect<CI.Workspace, unknown, any> =>
      target.exec(command(approved), { [CIInternal.grantedSecrets]: secrets, ...(check ? {
        [CIInternal.runSoFar]: { goals: targets, ended: marks.ended ?? [], takes: (marks.takes ?? []).flatMap(id => { const from = gaveBy.get(id); return from === undefined ? [] : [{ id, from }]; }) },
        [CIInternal.commandPrinted]: ({ gave }) => { if (gave) heard(gave); } } : {}) }).pipe(Effect.catchIf(
        (error): error is CI.CommandError => error instanceof CI.CommandError && error.exitCode === approvalExitCode &&
          approvalRequestOf(error) !== undefined,
        error => Effect.gen(function* () {
          const request = approvalRequestOf(error)!;
          const next = nextApproval(approved, request);
          if (!next) return yield* Effect.fail(error);
          // The step's last run asked the same and was approved, and nothing it read changed since.
          const earlier = check && marks.stepId && options.approved && !force &&
            (yield* Effect.promise(() => options.approved!({ stepId: marks.stepId!, command: command(next), asked: command(approved), cwd: checkDirectory, secrets, sameCommit: marks.followed === true }).catch(() => false)));
          if (earlier) {
            if (earlier !== true && earlier.gave) heard(earlier.gave);
            yield* Effect.logInfo(`${request.stepId}: ⚡ previously approved: ${request.title}: same request, inputs unchanged, reused`);
            return target;
          }
          // The container may stop while the run waits; keep the installed checkout.
          const saved = yield* target.checkpoint(`awaiting approval ${approved.length + 1}`);
          held.push(saved.handle);
          const approval = yield* CI.Approval;
          yield* Effect.tapError(approval.request({
            // Asked again with another request: another approval, never the first one's answer replayed.
            id: approved.some(entry => entry.stepId === request.stepId) ? `${request.stepId} ${request.key}` : request.stepId,
            title: request.title,
            summary: request.summary,
            ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
            ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
          }), () => Effect.sync(() => { if (marks.stepId === hostStep(request.stepId)) ownFailures.add(marks.stepId); else if (marks.stepId && !marks.needs?.includes(request.stepId)) prerequisiteFailures.add(marks.stepId); }));
          const restored = yield* saved.restore();
          yield* writeEvidence(restored);
          return yield* attempt(restored, next);
        }),
      ));
    const passed = yield* attempt(workspace, []);
    if (reporting) {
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
  /** Plans in `workspace`, the project's folder of `repository`: planScript's output. `ended`: the steps that ended. */
  const planCommandIn = (goals: ReadonlyArray<string>, repository: CI.Workspace, ended: ReadonlyArray<CIInternal.EndedStep> = []) => {
    // The plan goes in the repository's own `.git`, above a monorepo project's directory.
    const written = root === "." ? planFile : `${root.split("/").map(() => "..").join("/")}/${planFile}`;
    const planFlags = flags.filter(flag => flag.startsWith("--workflow")).join(" ");
    // As the host workspace, as each check's `effect-ci run` is: a local run's `git status`
    // reads every file, and the traced plan would depend on the whole tree.
    const planCommand = [...cli, `R="$r" GOALS='${goals.join(" ")}' FLAGS='${planFlags}' EFFECT_CI_HOST_WORKSPACE=1 EFFECT_CI_ENDED_CHECKS=${shellQuote(JSON.stringify(ended))}`,
      `node --input-type=module > ${written} <<'EFFECT_CI_PLAN' || true\n${planScript}\nEFFECT_CI_PLAN`].join(" ");
    return (workspace: CI.Workspace) => Effect.gen(function* () {
      yield* workspace.exec(`rm -f ${written}; ${planCommand}`, { [CIInternal.uncached]: true });
      const text = yield* repository.readFile(planFile).pipe(Effect.orElseSucceed(() => undefined));
      return text ? yield* Effect.try(() => JSON.parse(text) as unknown).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
    });
  };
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
        const values = before.length && !("refused" in whole) ? (splitPlan(whole.planned, options.event) as NextChecks).values : undefined;
        if (before.length) return { checks: before, image: asked as string, ...(values ? { values } : {}) };
      }
      if (imageAsked(isolated.planned)) return { image: imageAsked(isolated.planned)! };
      const failure = planFailure(isolated.planned);
      if (failure !== undefined) return yield* planFailed(failure, versions);
      const unchecked = nothingChecked(isolated.planned, options.event);
      if (unchecked) return yield* unchecked;
      const next = splitPlan(isolated.planned, options.event);
      if (!next || !("checks" in next)) {
        const shared = sharedSecrets(isolated.planned, options.event);
        if (shared) return yield* shared;
        // It makes a check while it runs, or has none: it runs whole, with nothing left to plan.
        yield* Effect.logInfo("planned with no Container: no check runs by itself, so the whole workflow runs here");
        const repository = yield* checkout;
        yield* runGoals(yield* install(repository), isolated.goals, false, planSecrets(isolated.planned, options.event));
        return noticedWith([...differs, ...skippedSteps(isolated.planned, options.event)]);
      }
      yield* Effect.logInfo(`planned ${next.checks.length} checks with no Container`);
      return { ...next, ...noticedWith([...differs, ...skippedSteps(isolated.planned, options.event)]) };
    }
    // Never silent: planning here costs a checkout and a Container on every push (4-9 s).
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
      const planIn = planCommandIn(goals, repository);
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
      if (next && "checks" in next) return { ...next, checkedOut: true, ...skipped };
      const shared = sharedSecrets(plan, options.event);
      if (shared) return yield* shared;
    }
    yield* runGoals(installed ?? (yield* install(repository)), goals, false, declared);
    return skipped;
  });
  /** One planned check, in its own Container: a fresh checkout of the commit in the
   * run's image, its install, then `effect-ci run <target>`. */
  const checks = new Map<string, Effect.Effect<unknown, unknown, any>>();
  /** The host's step that ran each of the project's steps whose value the workflow got. */
  const gaveBy = new Map<string, string>();
  /** What each check that ran here did, for `ended`. */
  const seen = new Map<string, Partial<CheckEnd>>();
  /** The checks whose own step failed, or refused its approval: what it needs passed. */
  const ownFailures = new Set<string>();
  /** Those where something they need failed. Any other end isn't one the code can go on from: it crashed, was cancelled, its
   * Container was lost, or a step failed that the workflow asks for before it. */
  const prerequisiteFailures = new Set<string>();
  /** Those that did something the workflow's code goes by, besides what they returned. */
  const shares = new Set<string>();
  const saw = (check: PlannedCheck, what: Partial<CheckEnd>) => { seen.set(check.stepId, { ...seen.get(check.stepId), ...what }); };
  interface CheckEnded { readonly check: string; readonly replaced?: string; readonly gave?: CIInternal.StepsGave }
  const checkAction = (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>): Effect.Effect<unknown, unknown, any> => {
    let action = checks.get(check.stepId);
    if (action) return action;
    const step = CI.step<CheckEnded>(check.stepId, function* () {
      const already = replacedCommit(options.alreadyReplaced, check.stepId);
      if (already) return { check: check.target, replaced: already };
      for (const before of check.after) {
        const previous = all.get(before);
        const done = previous && (yield* checkAction(previous, all).pipe(Effect.tapError(() => Effect.sync(() =>
          saw(check, { result: "cancelled", why: `${previous.stepId} ${seen.get(previous.stepId)?.result === "cancelled" ? "was cancelled" : "failed"}` }))))) as { readonly replaced?: string } | undefined;
        // What it follows is live from a newer commit: this one has nothing of its own to check.
        if (done?.replaced) return { check: check.target, replaced: done.replaced };
      }
      if ((yield* CI.executionMode) !== "plan" && options.reuse && !force) {
        // Its last pass on this branch read nothing this commit changed: no Container, checkout or install.
        const command = goalsCommand([check.target], true, trusted !== undefined, [], check);
        const earlier = yield* Effect.promise(() => options.reuse!({ stepId: check.stepId, command, cwd: checkDirectory, secrets: check.secrets }).catch(() => false));
        if (earlier) {
          yield* Effect.logInfo(`${check.stepId}: passed on an earlier commit, inputs unchanged, reused`);
          saw(check, { result: "reused" });
          return { check: check.target, ...(earlier !== true && earlier.gave ? { gave: earlier.gave } : {}) };
        }
      }
      if ((yield* CI.executionMode) === "plan") { if (!options.checkout) yield* checkout; return { check: check.target }; }
      const release = Effect.promise(() => options.releaseCheck?.(check.stepId).catch(() => undefined) ?? Promise.resolve());
      return yield* Effect.ensuring(Effect.gen(function* () {
        const repository = options.checkout ?? (yield* checkout);
        const workspace = yield* install(repository, ({ stderr }) => saw(check, installedBy(stderr)));
        let gave: CIInternal.StepsGave | undefined;
        return yield* runGoals(workspace, [check.target], true, check.secrets, check, told => { gave = told; }).pipe(
          Effect.map((): CheckEnded => ({ check: check.target, ...(gave ? { gave } : {}) })),
          Effect.tapError(error => Effect.sync(() => {
            if (error instanceof CI.CommandError && error.exitCode === sharedStateExitCode) shares.add(check.stepId);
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
        if (seen.get(check.stepId)?.result !== "cancelled") saw(check, { failure: { ...checkFailure(error), target: check.byId ? `--step ${shellQuote(check.target)}` : check.target } });
      }))), release);
    }, check.memory ? { memory: check.memory } : {});
    checks.set(check.stepId, action = step);
    return action;
  };
  /** The whole workflow, in a Container of its own. */
  const wholeStep = "whole workflow";
  const runWhole = CI.step(wholeStep, () => Effect.ensuring(Effect.gen(function* () {
    const repository = options.checkout ?? (yield* checkout), goals = yield* goalsOf(root === "." ? repository : repository.directory(root));
    yield* runGoals(yield* install(repository), goals, false, []);
  }), Effect.promise(() => options.releaseCheck?.(wholeStep).catch(() => undefined) ?? Promise.resolve())));
  /** What the workflow asks for once these steps ended: its code runs again, with what they returned, or failed. */
  const nextChecks = (ended: ReadonlyArray<CIInternal.EndedStep>) => Effect.gen(function* () {
    const sandboxed = root !== "." || !options.planInIsolate ? undefined
      : yield* Effect.promise(() => options.planInIsolate!(targets, workflow ?? ".agents/ci.ts", undefined, ended).catch(() => ({ refused: "" })));
    const stepId = `plan after ${ended.map(({ id }) => id).join(", ")}`;
    const planned = sandboxed && !("refused" in sandboxed) ? sandboxed.planned : yield* CI.step<unknown>(stepId, () => Effect.ensuring(Effect.gen(function* () {
      const repository = options.checkout ?? (yield* checkout), unInstalled = root === "." ? repository : repository.directory(root);
      const planIn = planCommandIn(yield* goalsOf(unInstalled), repository, ended), plan = yield* planIn(unInstalled);
      return splitPlan(plan, options.event) ? plan : yield* planIn(yield* install(repository));
    }), Effect.promise(() => options.releaseCheck?.(stepId).catch(() => undefined) ?? Promise.resolve())));
    const failure = planFailure(planned);
    if (failure !== undefined) return yield* planFailed(failure);
    const next = splitPlan(planned, options.event), looked = (planned as { readonly plan: { readonly plan: { readonly next?: CIInternal.PlanChecks } } }).plan.plan.next?.looked;
    if (looked?.length) return yield* new PlanFailed({ message: looksAt(looked) });
    if (!next || !("checks" in next)) return yield* new PlanFailed({ message: next && next.unknown.length ? goesBy(next.unknown) : `after ${ended.map(({ id }) => id).join(" and ")}, ci.ts ${next && next.made.length ? `makes a step while it runs, so it can't run in a Container of its own: ${next.made.join(", ")}` : "asks for other steps each time it runs, so a host can't tell what comes next"}` });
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
      const ended: Array<CIInternal.EndedStep> = [...options.gave ?? []];
      const ask = (checked: ReadonlyArray<string>, replaced: Replaced = {}) => Effect.suspend(() => {
        const gave = ended.filter(step => "given" in step);
        options.askImage?.({ message: image!, checked, replaced, ...(gave.length ? { gave } : {}) });
        return Effect.fail(new PlanImageRequired({ message: image! }));
      });
      if (image && !planned.checks) return yield* ask([]);
      if (!planned.checks) return;
      // Those that passed in the run's first image, before it started again in this one.
      const passed = new Set(options.checked), started = new Set<string>(), failed: Array<CIInternal.FailedCheck> = [];
      const planning = (yield* CI.executionMode) === "plan", replaced: Record<string, string> = {}, errors: Array<Cause.Cause<unknown>> = [];
      const slots = yield* Semaphore.make(Math.max(1, options.containers ?? defaultRunContainers)), turn = yield* Semaphore.make(1);
      let next = planned, lost = false, stuck = false, whole = false;
      /** How many times a check ended as the plan didn't say, and up to which of them the plan goes by. */
      let news = 0, known = 0;
      /** Until the plan goes by all of them, nothing starts. An older one is never put in the place of a newer. */
      const replan = turn.withPermits(1)(Effect.gen(function* () {
        if (known === news || stuck) return;
        const upTo = news, now = yield* Effect.exit(nextChecks([...ended]));
        known = upTo;
        if (Exit.isSuccess(now)) next = now.value;
        else { errors.unshift(now.cause); next = { ...next, passes: false }; stuck = true; }
      }));
      const asPlanned = (id: string, given: CIInternal.Given) => CIInternal.sameGiven(given, next.values && Object.hasOwn(next.values, id) ? next.values[id] : CIInternal.nothing);
      const current = () => next.checks!.filter(check => !options.checked?.includes(check.stepId)).map(check => ({ ...check, after: check.after.filter(id => !options.checked?.includes(id)), ...(ended.length ? { ended: [...ended] } : {}) }));
      const mayStart = (check: PlannedCheck) => known === news && !stuck && check.after.every(id => passed.has(id));
      const runCheck = (stepId: string) => Effect.gen(function* () {
        // Decided once it has its turn: what ended meanwhile may have changed it, or what comes before it.
        let check!: PlannedCheck;
        const exit = yield* Effect.exit(slots.withPermits(1)(Effect.suspend((): Effect.Effect<unknown, unknown, any> => {
          const all = new Map(current().map(check => [check.stepId, check] as const)), now = all.get(stepId);
          if (!now || !mayStart(now)) { started.delete(stepId); return Effect.undefined; }
          return checkAction(check = now, all);
        })));
        if (!check) return;
        let value = Exit.isSuccess(exit) ? exit.value as CheckEnded : undefined, cause = Exit.isFailure(exit) ? exit.cause : undefined;
        const own = ownFailures.has(check.stepId);
        // A value nobody knows is never taken for the planned one.
        const gave = value?.gave?.values, untold = value && !value.replaced && !planning && [check.id ?? check.stepId, ...check.needs ?? []].find(id => next.values && Object.hasOwn(next.values, id) && !(gave && Object.hasOwn(gave, id)));
        if (untold) {
          value = undefined;
          saw(check, { result: "failed" });
          cause = Cause.fail(new PlanFailed({ message: `"${untold}" passed, but the host lost what it returned, so it can't tell what comes next: push again` }));
        }
        // With what it returned, its own process and the host's plan have to ask for the same.
        if (value?.gave && !planning && !image && Object.entries(gave!).some(([id, given]) => !asPlanned(id, given))) {
          const plan = yield* Effect.exit(nextChecks([...value.gave.ended.filter(step => !Object.hasOwn(gave!, step.id)), ...Object.entries(gave!).map(([id, given]) => ({ id, given }))]));
          if (Exit.isSuccess(plan) && plan.value.order !== value.gave.order) {
            value = undefined;
            shares.add(check.stepId);
            saw(check, { result: "failed" });
            cause = Cause.fail(new PlanFailed({ message: `"${check.id}" did something besides what it returned that ci.ts goes by, such as a file it wrote, and only the Container it ran in sees that. Return it from the step instead` }));
          }
        }
        if (!value && shares.has(check.stepId)) {
          stuck = true;
          // In one process the code sees it. Not beside a secret, nor after a step that must run once.
          whole ||= !next.secrets && !next.checks!.some(({ stepId, always }) => always && started.has(stepId));
          if (whole) seen.set(check.stepId, { result: "cancelled", why: "ci.ts goes by more than it returned, so the whole workflow runs in one Container" });
        }
        // The workflow's code says whether it goes on without it.
        const typed = !value && !untold && !shares.has(check.stepId) && seen.get(check.stepId)?.result !== "cancelled" && (own || prerequisiteFailures.has(check.stepId)), recovers = typed && (check.recovers === "any" || (check.recovers === "own" && own));
        // Nothing ran in a plan; and one left to a later commit was said by the run's first try.
        if (!planning && !replacedCommit(options.alreadyReplaced, check.stepId)) {
          const { result, ...what } = seen.get(check.stepId) ?? {};
          options.ended?.({ check: check.stepId, result: result ?? (value?.replaced ? "cancelled" : value ? "passed" : "failed"), ...what,
            ...(value?.replaced && !what.why ? { why: `${value.replaced.slice(0, 7)} landed later` } : {}), ...(recovers ? { optional: true as const } : {}) });
        }
        if (value) {
          if (value.replaced) replaced[check.stepId] = value.replaced;
          // One that another check runs too gives the workflow what that one's own run returned.
          for (const [id, given] of Object.entries(gave ?? {})) if (!planning && (id === check.id || (next.asked?.includes(hostStep(id)) && !next.checks!.some(other => other.id === id)))) {
            ended.push({ id, given });
            gaveBy.set(id, check.stepId);
            if (!asPlanned(id, given)) news++;
          }
          // Before it counts as passed, so nothing after it starts from what was only planned.
          if (!image) yield* replan;
          passed.add(check.stepId);
          return;
        }
        // What comes first in this image runs again in the next one, where its failure counts.
        if (image && recovers) return;
        errors.push(cause!);
        const end = { id: check.id ?? check.stepId, own, ...(typed ? {} : { stuck: true as const }) };
        failed.push(end);
        ended.push(end);
        // Not a failure of the run: the whole workflow says that.
        if (whole) return yield* CI.optional(checkAction(check, new Map(current().map(check => [check.stepId, check] as const)))).pipe(Effect.asVoid);
        if (!recovers) {
          lost = true;
          if (check.looks && seen.get(check.stepId)?.result !== "cancelled") yield* Effect.logWarning(looksAt([check.id ?? check.stepId]));
          return;
        }
        news++;
        yield* replan;
        if (stuck) return;
        // Shows it as a warning.
        yield* CI.optional(checkAction(check, new Map(current().map(check => [check.stepId, check] as const))));
      });
      // Every check runs to its end, as GitHub runs every job: a failed or cancelled
      // check doesn't stop the others (a newer commit's run may be waiting for one).
      const go: Effect.Effect<void, unknown, any> = Effect.suspend(() => {
        const ready = current().filter(check => !started.has(check.stepId) && mayStart(check));
        for (const check of ready) started.add(check.stepId);
        return Effect.forEach(ready, check => runCheck(check.stepId).pipe(Effect.andThen(go)), { concurrency: "unbounded", discard: true });
      });
      if (!image && ended.some(step => "given" in step && !CIInternal.sameGiven(step.given, next.values?.[step.id] ?? CIInternal.nothing))) { news++; yield* replan; }
      yield* go.pipe(Effect.ensuring(Effect.promise(() => options.forget?.([...new Set(gaveBy.values())]).catch(() => undefined) ?? Promise.resolve())));
      if (!planning) for (const check of next.checks!) if (!started.has(check.stepId) && !passed.has(check.stepId)) {
        const before = check.after.find(id => !passed.has(id));
        options.ended?.({ check: check.stepId, result: "cancelled", why: !before ? "what comes next isn't known" : failed.some(({ id }) => hostStep(id) === before) ? `${before} failed` : `${before} was cancelled` });
      }
      if (whole) {
        yield* Effect.logInfo("a step changes what ci.ts goes by: the whole workflow runs in one Container");
        return yield* runWhole;
      }
      if (image) {
        if (errors.length) return yield* Effect.failCause(errors[0]!);
        return yield* ask(next.checks!.map(check => check.stepId).filter(stepId => passed.has(stepId) && !replacedCommit(replaced, stepId)), replaced);
      }
      if (!planning) {
        if (lost || !next.passes || next.checks!.some(({ stepId }) => !passed.has(stepId))) return yield* errors.length ? Effect.failCause(errors[0]!) : planFailed(next.unclear ?? "its workflow doesn't pass");
        const other = [...started].find(id => !next.asked!.includes(id));
        if (other) return yield* new PlanFailed({ message: `ci.ts asked for "${other}" and, with the same results, a second time didn't: it can't depend on the time, or on chance` });
      }
      options.onReplaced?.(replaced);
    }),
  };
}
