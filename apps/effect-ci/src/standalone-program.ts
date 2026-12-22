import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import type { TrustedEvidence } from "@effect-ci/ci/input-evidence-match";
import { nodeUnavailableExit, projectNodeHome } from "@effect-ci/ci/project-node";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
  /** The host's step: the action's id, renamed only when it clashes with the host's own steps. */
  readonly stepId: string;
  /** Checks that run before this one: the project ordered them (`after`). */
  readonly after: ReadonlyArray<string>;
  /** Other checks wait for it. What it asks approval for is also what they do, which its own inputs don't tell. */
  readonly followed?: true;
  /** It asks for an approval, or waits for a check that does, maybe through others. */
  readonly approval?: true;
  readonly optional: boolean;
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
type CheckMarks = Partial<Pick<PlannedCheck, "stepId" | "untraced" | "always" | "byId" | "followed" | "approval">>;

interface PlanNodeShape {
  readonly id: string;
  readonly target?: unknown;
  readonly inline?: boolean;
  readonly required?: boolean;
  readonly loose?: ReadonlyArray<string>;
  readonly skips?: ReadonlyArray<string>;
  readonly within?: ReadonlyArray<string>;
  readonly ahead?: ReadonlyArray<string>;
  readonly late?: ReadonlyArray<string>;
  readonly dependencies: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  readonly optional?: boolean;
  readonly always?: boolean;
  readonly rollbackFor?: string;
  readonly condition?: CI.Condition;
  readonly unused?: boolean;
  readonly kind?: string;
  readonly approvals?: ReadonlyArray<unknown>;
  readonly unsure?: boolean;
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

/** The host's own steps: they run in the run's own Container, never a check's. */
export const hostSteps: ReadonlySet<string> = new Set(["checkout", "project workflow", "planned checks"]);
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

/** The checks to fork from a project's plan (`planScript`'s output): every step the
 * goals ask for that no other one runs on its way.
 * Each runs its own prerequisites in its own Container, as a GitHub job does. A
 * rollback runs only inside its own action's run. Undefined when there is no plan (`planFailure`),
 * or a check can't run by itself: the workflow makes that step while it runs, so it may hold what an
 * earlier step returned. A check runs by the export of that very step (PlanNode.target), else by its id:
 * never by an exported workflow that ends in it, which may skip it, or let it fail. */
export const plannedChecks = (planned: unknown, event?: CI.Event): ReadonlyArray<PlannedCheck> | undefined => {
  const split = splitPlan(planned, event);
  return split && "checks" in split ? split.checks : undefined;
};
/** A workflow that can't be split: the steps it makes as it runs, the ones that wait for each other, and whether one
 * step runs all the others. */
interface Whole { readonly made: ReadonlyArray<string>; readonly unsure: ReadonlyArray<string>; readonly circle: ReadonlyArray<string>; readonly alone: boolean }
const splitPlan = (planned: unknown, event?: CI.Event): { readonly checks: ReadonlyArray<PlannedCheck> } | Whole | undefined => {
  const { plan } = (planned ?? {}) as { readonly plan?: { readonly plan?: { readonly nodes?: unknown } } };
  const nodes = plan?.plan?.nodes;
  if (planFailure(planned) !== undefined || !Array.isArray(nodes)) return undefined;
  const byId = new Map<string, PlanNodeShape>();
  for (const node of nodes as ReadonlyArray<PlanNodeShape>) {
    if (typeof node?.id !== "string" || !Array.isArray(node.dependencies) || !Array.isArray(node.after)) return undefined;
    byId.set(node.id, node);
  }
  const targetOf = (id: string) => { const target = byId.get(id)?.target; return typeof target === "string" && targetName.test(target) ? target : undefined; };
  const closures = new Map<string, ReadonlySet<string>>(), firmClosures = new Map<string, ReadonlySet<string>>();
  /** What `id` runs on its way; with `firm`, without what it may skip or let fail. */
  const closure = (id: string, firm = false): ReadonlySet<string> => {
    const known = firm ? firmClosures : closures;
    let found = known.get(id);
    if (found) return found;
    const seen = new Set<string>();
    const visit = (next: string) => {
      if (seen.has(next)) return;
      seen.add(next);
      const { dependencies = [], loose = [], skips = [] } = byId.get(next) ?? {};
      for (const dependency of dependencies) if (!skips.includes(dependency) && (!firm || !loose.includes(dependency))) visit(dependency);
    };
    visit(id);
    known.set(id, found = seen);
    return found;
  };
  // The plan lists every step with its `CI.when` condition; `effect-ci run <target>` runs
  // a target whatever its condition. A step whose condition this run's event fails (a
  // deploy on a branch or a merge-queue candidate) is no check here: the workflow skips it.
  const skipped = (id: string) => isSkipped(byId.get(id), event);
  const requested = [...byId.keys()].filter(id => !byId.get(id)!.rollbackFor && !skipped(id));
  const ends = requested.filter(id => !requested.some(other => other !== id && closure(other).has(id) &&
    // One the workflow asks for itself isn't proven by a check that may go on without it.
    (byId.get(id)!.required !== true || (byId.get(other)!.optional !== true && closure(other, true).has(id)))));
  // What proves a step the workflow asks for has to be a check of its own that must pass.
  const proven = (id: string) => ends.some(end => byId.get(end)!.optional !== true && closure(end, true).has(id));
  const missing = requested.filter(id => byId.get(id)!.required === true && !ends.includes(id) && !proven(id));
  const leaves = [...ends, ...missing.filter(id => !missing.some(other => other !== id && closure(other, true).has(id)))];
  /** What `id` uses itself, but too late in its own run: it waits for them too, and they are checks of their own. */
  const lateOf = (id: string) => (byId.get(id)?.late ?? []).filter(step => requested.includes(step));
  /** The steps `id` waits for. The plan gives a step only the nearest ones before it: one this event skips stands for all it yields and waits for itself.
   * One an earlier step uses first waits for what's ahead of that step. */
  const waits = (id: string): ReadonlySet<string> => {
    const firm = closure(id, true), found = new Set(lateOf(id)), seen = new Set<string>();
    const wait = (nodes: Iterable<string>) => { for (const node of nodes) for (const before of [...byId.get(node)?.after ?? [], ...byId.get(node)?.ahead ?? []]) if (!firm.has(before) && !seen.has(before)) {
      seen.add(before);
      const stands = skipped(before) ? closure(before) : [before];
      for (const step of stands) if (!firm.has(step) && requested.includes(step)) found.add(step);
      // Nor does an optional check that runs it say that it passed, or what's ahead of it: what it uses may be a check that must.
      if (skipped(before) || !leaves.some(leaf => byId.get(leaf)!.optional !== true && closure(leaf, true).has(before))) {
        for (const step of closure(before)) if (!firm.has(step) && leaves.includes(step)) found.add(step);
        wait(closure(before));
      }
    } };
    wait([...closure(id), ...byId.get(id)?.within ?? []]);
    return found;
  };
  const runsOf = (id: string, node: string) => leaves.includes(node) ? [node] : leaves.filter(other => other !== id && closure(other).has(node));
  const afterOf = (id: string) => { const nodes = [...waits(id)].flatMap(node => runsOf(id, node)); return leaves.filter(other => nodes.includes(other)); };
  /** `id` waits for `other`, maybe through others. */
  const follows = (id: string, other: string, seen = new Set<string>()): boolean => afterOf(id).some(before => before === other || (!seen.has(before) && (seen.add(before), follows(before, other, seen))));
  // `yield* test; yield* deploy; yield* smoke`, where `smoke` uses `test`: `deploy` can't wait for `smoke`, so `test` is a check too.
  for (let count = -1; count !== leaves.length;) {
    count = leaves.length;
    const late = leaves.flatMap(id => [...waits(id)].filter(node => !leaves.includes(node) && (lateOf(id).includes(node) || runsOf(id, node).some(other => follows(other, id)))));
    leaves.push(...new Set(late));
  }
  const circle = leaves.filter(id => follows(id, id)), made = leaves.filter(id => !targetOf(id) && byId.get(id)!.inline === true);
  // A value only a run knows may decide what comes after it (`if (changed) yield* approve`), so only a run asks for that.
  const unsure = requested.filter(id => byId.get(id)!.unsure === true);
  // One step that runs all the others holds what it would as a check of its own.
  if (!leaves.length || circle.length || made.length || unsure.length) return { made, circle, unsure, alone: !unsure.length && requested.some(id => requested.every(other => closure(id).has(other))) };
  const stepId = (id: string) => hostSteps.has(id) ? `${id} (check)` : id;
  const checks = leaves.map((id): PlannedCheck => {
    const own = closure(id), after = afterOf(id);
    // Its whole run (prerequisites included) is one traced process on the host, and fspy can't
    // trace inside a trace: one `trace: false` command makes the check untraced.
    const untraced = [...own].some(node => byId.get(node)?.commands?.some(command => command?.trace === false));
    return { target: targetOf(id) ?? id, ...(targetOf(id) ? {} : { byId: true as const }), stepId: stepId(id), after: after.map(stepId), optional: byId.get(id)!.optional === true,
      ...(untraced ? { untraced: true as const } : {}),
      ...([...own].some(node => byId.get(node)?.always === true) ? { always: true as const } : {}), secrets: declaredSecrets(byId, [...own].filter(node => !skipped(node))),
      ...(largestMemory(byId, own) ? { memory: largestMemory(byId, own) } : {}) };
  });
  const asking = new Set(leaves.filter(id => [...closure(id)].some(node => byId.get(node)?.approvals?.length || byId.get(node)?.kind === "approval")).map(stepId));
  for (let count = -1; count !== asking.size;) { count = asking.size; for (const check of checks) if (check.after.some(id => asking.has(id))) asking.add(check.stepId); }
  return { checks: checks.map(check => ({ ...check, ...(checks.some(other => other.after.includes(check.stepId)) ? { followed: true as const } : {}), ...(asking.has(check.stepId) ? { approval: true as const } : {}) })) };
};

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
const quoted = (names: ReadonlyArray<string>) => names.map(name => `"${name}"`).join(", ").replace(/, ([^,]*)$/, " and $1");
/** A workflow that can't be split runs in one Container, where every step could read every secret another declares, the
 * deploy token too. So it doesn't run: the message names the steps, and what to change. */
export const sharedSecrets = (planned: unknown, event?: CI.Event): PlanFailed | undefined => {
  const split = splitPlan(planned, event), secrets = planSecrets(planned, event);
  if (!secrets.length || (split && ("checks" in split || split.alone))) return undefined;
  if (!split) return new PlanFailed({ message: `no check ran: this host can't read the workflow's plan, and its steps declare secrets (${secrets.join(", ")}). Update the host: ci setup` });
  const nodes = (planned as { readonly plan: { readonly plan: { readonly nodes: ReadonlyArray<PlanNodeShape> } } }).plan.plan.nodes;
  const holders = nodes.filter(node => !isSkipped(node, event) && node.secrets?.length).map(({ id }) => id);
  const { made, circle, unsure } = split, asks = unsure.some(id => nodes.some(node => node.id === id && node.kind === "approval"));
  const why = asks ? "The approval in the workflow itself may show what an earlier step returned, and for now a host can't know that before it runs. Until it can, ask in a step of its own that yields that step: " +
      "export const approve = CI.step(\"approve\", function* () { const v = yield* version; yield* CI.approval({ title: `Ship ${v}?` }) })"
    : unsure.length ? `An earlier step returns a value to the workflow, and for now a host can't know before it runs whether that changes what comes next (${quoted(unsure)}). Until it can, use the value inside a step: ` +
      'export const release = CI.step("release", function* () { const v = yield* version; if (v) yield* approve; yield* deploy })'
    : made.length ? `The workflow makes ${quoted(made)} while it runs, so ${made.length > 1 ? "they" : "it"} can't run in a Container of ${made.length > 1 ? "their" : "its"} own. ` +
      `Make ${made.length > 1 ? "each" : "it"} at the top of ci.ts and export it: export const ${identifier(made[0]!)} = CI.step(${JSON.stringify(made[0]!)}, …)`
    : `${quoted(circle)} wait for each other. Ask for the steps they share first, in the same order everywhere`;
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
  const inImage = new Set(imaged.map(id => hostSteps.has(id) ? `${id} (check)` : id));
  let before = all.filter(check => !inImage.has(check.stepId));
  for (let count = -1; count !== before.length;) {
    count = before.length;
    const others = all.filter(check => !before.includes(check));
    before = before.filter(check => others.every(other => other.after.includes(check.stepId)) && check.after.every(id => before.some(item => item.stepId === id)));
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
  readonly reuse?: (check: CheckCommand) => Promise<boolean>;
  /** Whether the check's last approved pass counts for this commit: `command` is its command once this
   * same request is approved, `asked` the one that just stopped to ask. `sameCommit`: only a pass of this very commit does. */
  readonly approved?: (check: CheckCommand & { readonly asked: string; readonly sameCommit: boolean }) => Promise<boolean>;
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
   * why it can't (the host then plans in a Container, and the run says so). `image`: as if in that one. */
  /** What a push of the same files, or of files no check read, is answered from (kept-plan.ts): how this run was planned. */
  readonly planned?: (plan: RunPlan) => void;
  /** An earlier Container's plan, when nothing it read changed: this run plans with no Container. */
  readonly keptPlan?: () => Promise<RunPlan | undefined>;
  readonly planInIsolate?: ((goals: ReadonlyArray<string>, workflowPath: string, image?: string) => Promise<SandboxPlan | { readonly refused: string }>) | undefined;
}

/** A command as the host's reuse question names it (`options.reuse`). */
export interface AskedCommand { readonly stepId: string; readonly command: string; readonly cwd: string; readonly secrets: ReadonlyArray<string> }
/** A run's plan: its checks, and what it depends on: files the sandbox read, or the command a Container ran, traced as a check is. */
export type RunPlan = { readonly checks: ReadonlyArray<string> } & (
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
    const shared = manager !== "pnpm" ? CI.lockedInstall[manager]
      : `pnpm install --frozen-lockfile --filter '{${packageJson === undefined ? "." : `./${root}`}}...'`;
    yield* repository.exec(projectInstall(packageJson === undefined ? shared : `${shared} && { ${listed(manager, root)} || (cd './${root}' && npm install --no-package-lock); }`, root), shown);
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
      ...(marks.untraced ? [CIInternal.untracedCheckMarker] : []), ...(marks.always ? [CIInternal.alwaysCheckMarker] : []), ...(marks.approval ? [CIInternal.approvalCheckMarker] : []),
      "EFFECT_CI_HOSTED_APPROVALS=1 EFFECT_CI_HOST_WORKSPACE=1 EFFECT_CI_INSTALL_TRACE=/workspace/.effect-ci-install.json",
      ...approvalVariables(approved),
      "$r run", ...(marks.byId ? [...targets, `--step=${shellQuote(goals[0]!)}`] : goals), ...flags,
      "--format=text"].join(" ");

  /** The folder a check's command runs in. */
  const checkDirectory = root === "." ? checkoutDirectory : `${checkoutDirectory}/${root}`;
  /** Run `goals` with the CLI in `workspace`, answering approvals, and report its passing checks.
   * Its one `effect-ci run` command is granted `secrets`: the host gives it those and no others. */
  const runGoals = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean, secrets: ReadonlyArray<string>, marks: CheckMarks = {}) => {
    // Approval checkpoints this call took: released when it ends, whether the step was
    // approved and ran, was rejected, or failed. The container may resume from one until then.
    const held: Array<CI.WorkspaceCheckpointHandle> = [];
    const release = Effect.promise(async () => {
      for (const handle of held.splice(0)) await options.releaseCheckpoint?.(handle).catch(() => undefined);
    });
    return Effect.ensuring(runGoalsHolding(workspace, goals, check, held, secrets, marks), release);
  };
  const runGoalsHolding = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean,
    held: Array<CI.WorkspaceCheckpointHandle>, secrets: ReadonlyArray<string>, marks: CheckMarks) => Effect.gen(function* () {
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
      target.exec(command(approved), { [CIInternal.grantedSecrets]: secrets }).pipe(Effect.catchIf(
        (error): error is CI.CommandError => error instanceof CI.CommandError && error.exitCode === approvalExitCode &&
          approvalRequestOf(error) !== undefined,
        error => Effect.gen(function* () {
          const request = approvalRequestOf(error)!;
          const next = nextApproval(approved, request);
          if (!next) return yield* Effect.fail(error);
          // The step's last run asked the same and was approved, and nothing it read changed since.
          if (check && marks.stepId && options.approved && !force &&
            (yield* Effect.promise(() => options.approved!({ stepId: marks.stepId!, command: command(next), asked: command(approved), cwd: checkDirectory, secrets, sameCommit: marks.followed === true }).catch(() => false)))) {
            yield* Effect.logInfo(`${request.stepId}: ⚡ previously approved: ${request.title}: same request, inputs unchanged, reused`);
            return target;
          }
          // The container may stop while the run waits; keep the installed checkout.
          const saved = yield* target.checkpoint(`awaiting approval ${approved.length + 1}`);
          held.push(saved.handle);
          const approval = yield* CI.Approval;
          yield* approval.request({
            // Asked again with another request: another approval, never the first one's answer replayed.
            id: approved.some(entry => entry.stepId === request.stepId) ? `${request.stepId} ${request.key}` : request.stepId,
            title: request.title,
            summary: request.summary,
            ...(request.approveLabel ? { approveLabel: request.approveLabel } : {}),
            ...(request.rejectLabel ? { rejectLabel: request.rejectLabel } : {}),
          });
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
  const noticedWith = (lines: ReadonlyArray<string>) => lines.length ? { notice: lines.join("\n") } : {};
  /** Plans the project here. A workflow that can't be planned fails the run with its error: nothing runs, lands or deploys.
   * One whose plan lists a check the workflow makes as it runs, runs whole here instead. */
  const project = CI.step<{ readonly checks?: ReadonlyArray<PlannedCheck>; readonly checkedOut?: true; readonly notice?: string; readonly image?: string }>("project workflow", function* () {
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
      const checks = plannedChecks(isolated.planned, options.event);
      if (!checks?.length) {
        const shared = sharedSecrets(isolated.planned, options.event);
        if (shared) return yield* shared;
        // It makes a check while it runs, or has none: it runs whole, with nothing left to plan.
        yield* Effect.logInfo("planned with no Container: no check runs by itself, so the whole workflow runs here");
        const repository = yield* checkout;
        yield* runGoals(yield* install(repository), isolated.goals, false, planSecrets(isolated.planned, options.event));
        return noticedWith([...differs, ...skippedSteps(isolated.planned, options.event)]);
      }
      yield* Effect.logInfo(`planned ${checks.length} checks with no Container`);
      options.planned?.({ checks: checks.map(check => check.stepId), reads: isolated.reads, dirs: isolated.dirs });
      return { checks, ...noticedWith([...differs, ...skippedSteps(isolated.planned, options.event)]) };
    }
    // Never silent: planning here costs a checkout and a Container on every push (4-9 s).
    const kept = !planning && !targets.length && !workflow ? yield* Effect.promise(async () => options.keptPlan?.().catch(() => undefined)) : undefined;
    const again = kept && "text" in kept ? JSON.parse(kept.text) as unknown : undefined, keptChecks = plannedChecks(again, options.event);
    if (kept && keptChecks?.length) {
      yield* Effect.logInfo("planned with no Container: nothing the last plan read changed");
      options.planned?.(kept);
      return { checks: keptChecks, ...noticedWith([...differs, ...skippedSteps(again, options.event)]) };
    }
    const notice = isolated ? `planned in a Container, not the sandbox: ${isolated.refused}` : undefined;
    if (notice) yield* Effect.logWarning(notice);
    const notices = [...differs, ...notice ? [notice] : []];
    let skipped = noticedWith(notices);
    const repository = yield* checkout;
    if (fanOut && planning)
      // The Worker's own plan can't see the project's checks: a stand-in marks the
      // checkout as forked. Each check checks the commit out in its own Container.
      return { checks: [{ target: "planned checks", stepId: "planned checks", after: [], optional: false, secrets: [] }] };
    const unInstalled = root === "." ? repository : repository.directory(root);
    const goals = yield* goalsOf(unInstalled);
    // The whole workflow in one command (no plan to fork): granted every secret the plan declares.
    let declared: ReadonlyArray<string> = [];
    let installed: CI.Workspace | undefined;
    if (fanOut) {
      // The plan goes in the repository's own `.git`, above a monorepo project's directory.
      const written = root === "." ? planFile : `${root.split("/").map(() => "..").join("/")}/${planFile}`;
      const planFlags = flags.filter(flag => flag.startsWith("--workflow")).join(" ");
      // As the host workspace, as each check's `effect-ci run` is: a local run's `git status`
      // reads every file, and the traced plan would depend on the whole tree.
      const planCommand = [...cli, `${checkRunMarker} ${CIInternal.planCheckMarker} R="$r" GOALS='${goals.join(" ")}' FLAGS='${planFlags}' EFFECT_CI_HOST_WORKSPACE=1`,
        `node --input-type=module > ${written} <<'EFFECT_CI_PLAN' || true\n${planScript}\nEFFECT_CI_PLAN`].join(" ");
      // Traced as a check is, so a later run knows what it read.
      const asked = `# effect-ci plan\nrm -f ${written}; ${planCommand}`;
      let text: string | undefined;
      const planIn = (workspace: CI.Workspace) => Effect.gen(function* () {
        yield* workspace.exec(asked, { [CIInternal.uncached]: true });
        text = yield* repository.readFile(planFile).pipe(Effect.orElseSucceed(() => undefined));
        const plan = text;
        return plan ? yield* Effect.try(() => JSON.parse(plan) as unknown).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
      });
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
      const checks = plannedChecks(plan, options.event);
      skipped = noticedWith([...notices, ...skippedSteps(plan, options.event)]);
      declared = planSecrets(plan, options.event);
      if (checks?.length) {
        options.planned?.({ checks: checks.map(check => check.stepId), asked: { stepId: "project workflow", command: asked, cwd: checkDirectory, secrets: [] }, text: text! });
        return { checks, checkedOut: true, ...skipped };
      }
      const shared = sharedSecrets(plan, options.event);
      if (shared) return yield* shared;
    }
    yield* runGoals(installed ?? (yield* install(repository)), goals, false, declared);
    return skipped;
  });
  /** One planned check, in its own Container: a fresh checkout of the commit in the
   * run's image, its install, then `effect-ci run <target>`. */
  const checks = new Map<string, Effect.Effect<unknown, unknown, any>>();
  /** What each check that ran here did, for `ended`. */
  const seen = new Map<string, Partial<CheckEnd>>();
  const saw = (check: PlannedCheck, what: Partial<CheckEnd>) => { seen.set(check.stepId, { ...seen.get(check.stepId), ...what }); };
  const checkAction = (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>): Effect.Effect<unknown, unknown, any> => {
    let action = checks.get(check.stepId);
    if (action) return action;
    const step = CI.step<{ readonly check: string; readonly replaced?: string }>(check.stepId, function* () {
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
        if (yield* Effect.promise(() => options.reuse!({ stepId: check.stepId, command, cwd: checkDirectory, secrets: check.secrets }).catch(() => false))) {
          yield* Effect.logInfo(`${check.stepId}: passed on an earlier commit, inputs unchanged, reused`);
          saw(check, { result: "reused" });
          return { check: check.target };
        }
      }
      if ((yield* CI.executionMode) === "plan") { if (!options.checkout) yield* checkout; return { check: check.target }; }
      const release = Effect.promise(() => options.releaseCheck?.(check.stepId).catch(() => undefined) ?? Promise.resolve());
      return yield* Effect.ensuring(Effect.gen(function* () {
        const repository = options.checkout ?? (yield* checkout);
        const workspace = yield* install(repository, ({ stderr }) => saw(check, installedBy(stderr)));
        return yield* runGoals(workspace, [check.target], true, check.secrets, check).pipe(
          Effect.as({ check: check.target }),
          Effect.tapError(error => Effect.sync(() => {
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
    action = check.optional ? CI.optional(step) : step;
    checks.set(check.stepId, action);
    return action;
  };
  return {
    workflow: CI.workflow("hosted-ci", function* () {
      const planned = yield* project;
      // No checks: the plan's Container ran the whole workflow, and is done too.
      if (options.checkout && (planned.checkedOut || !planned.checks)) yield* Effect.promise(() => options.releasePlan?.().catch(() => undefined) ?? Promise.resolve());
      const { image } = planned;
      const ask = (checked: ReadonlyArray<string>, replaced: Replaced = {}) => Effect.suspend(() => {
        options.askImage?.({ message: image!, checked, replaced });
        return Effect.fail(new PlanImageRequired({ message: image! }));
      });
      if (image && !planned.checks) return yield* ask([]);
      if (!planned.checks) return;
      // Those that passed in the run's first image, before it started again in this one.
      const passed = new Set(options.checked);
      const checks = planned.checks.filter(check => !passed.has(check.stepId)).map(check => ({ ...check, after: check.after.filter(id => !passed.has(id)) }));
      const all = new Map(checks.map(check => [check.stepId, check] as const));
      // Every check runs to its end, as GitHub runs every job: a failed or cancelled
      // check doesn't stop the others (a newer commit's run may be waiting for one).
      // Then the run fails with the first check that failed.
      const planning = (yield* CI.executionMode) === "plan";
      yield* Effect.forEach(checks, check => Effect.exit(checkAction(check, all)).pipe(Effect.tap(exit => Effect.sync(() => {
        // Nothing ran in a plan; and one left to a later commit was said by the run's first try.
        if (planning || replacedCommit(options.alreadyReplaced, check.stepId)) return;
        // An optional check that failed ends with no value.
        const value = Exit.isSuccess(exit) ? exit.value as { readonly replaced?: string } | undefined : undefined;
        const { result, ...what } = seen.get(check.stepId) ?? {};
        options.ended?.({ check: check.stepId, result: result ?? (value?.replaced ? "cancelled" : value ? "passed" : "failed"), ...what,
          ...(value?.replaced && !what.why ? { why: `${value.replaced.slice(0, 7)} landed later` } : {}), ...(check.optional ? { optional: true as const } : {}) });
      }))),
        { concurrency: Math.max(1, options.containers ?? defaultRunContainers), discard: true });
      const results = yield* Effect.forEach(checks, check => checkAction(check, all)) as Effect.Effect<ReadonlyArray<{ readonly replaced?: string } | undefined>, unknown, any>;
      const replaced: Replaced = Object.fromEntries(checks.flatMap((check, index) => results[index]?.replaced ? [[check.stepId, results[index].replaced]] : []));
      if (image) yield* ask(checks.map(check => check.stepId).filter(stepId => !replacedCommit(replaced, stepId)), replaced);
      options.onReplaced?.(replaced);
    }),
  };
}
