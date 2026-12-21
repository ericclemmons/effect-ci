import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import type { TrustedEvidence } from "@effect-ci/ci/input-evidence-match";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { buildCommand, pushCommand, type RequiredImage } from "./host-images.ts";

// Outside the checkout, so it never changes a traced directory listing.
const trustedEvidencePath = "/tmp/effect-ci-trusted-evidence.json";
// Where the run's CLI reports its own passing checks: inside `.git`, which no traced
// directory listing includes, and which a workspace snapshot carries to the host.
const hostEvidenceFile = ".git/effect-ci-host-evidence.jsonl";
/** The CLI's `CI_APPROVAL_UNAVAILABLE` exit (ExitCode.approval). */
const approvalExitCode = 4;
const maxApprovals = 16;
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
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

/** Root provisioning on each fresh image start (snapshot restores already carry
 * it). Every step is skipped when the image already has it, so a BYO Dockerfile
 * can preinstall any of them to start faster. The Effect CI runtime is the
 * published CLI at this host's version: the same `effect-ci run`. */
export const standaloneSetup = (cliVersion: string) => [
  "set -eu",
  "if ! command -v git >/dev/null || ! command -v curl >/dev/null || ! command -v python3 >/dev/null; then " +
    "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "bash ca-certificates curl git python3 >/dev/null && rm -rf /var/lib/apt/lists/*; fi",
  // No sudo: Cloudflare runs containers with no_new_privs, so sudo can never become root there.
  // A baked image's CLI is used only when it is this host's version.
  `${cliVersion === "latest" ? "command -v effect-ci >/dev/null" : `[ "$(effect-ci --version 2>/dev/null)" = '${cliVersion}' ]`} || npm install --global --no-fund --no-audit --loglevel=error effect-ci@${cliVersion}`,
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
export const imageBuildProgram = (required: RequiredImage) => buildAndPush(required.image, buildCommand(required));

/** `command` builds `effect-ci/<image>` from the run's checkout; then the push. */
export function buildAndPush(image: string, command: string) {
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
    return yield* repository.exec(pushCommand(image), { [CIInternal.uncached]: true });
  });
  return CI.workflow(`build ${image}`, () => push);
}

/** Marks the command that runs one planned check in its own Container. The host
 * supersedes that command, by inputs, on the run's branch; nothing else it runs. */
export const checkRunMarker = "EFFECT_CI_HOST_CHECK=1";
export const isCheckRun = (_stepId: string, command: string) => command.includes(checkRunMarker);
// Every file and folder of the repository, but Git's and the caches a tool keeps for itself, and
// the local Docker images: node (the CLI needs it) prints one digest.
const checkoutDigest = `node -e 'const f=require("fs"),c=require("child_process"),h=require("crypto").createHash("sha256");` +
  `const w=d=>{for(const e of f.readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){` +
  `if([".git",".effect-ci"].includes(e.name)||/[/]node_modules$/.test(d)&&[".cache",".vite",".vite-temp"].includes(e.name))continue;` +
  `const p=d+"/"+e.name;if(e.isDirectory()){h.update(p+"/\\n");w(p)}else{const s=f.lstatSync(p);h.update([p,s.size,s.mtimeMs,s.ino,s.mode].join()+"\\n")}}};` +
  `w(c.execSync("git rev-parse --show-toplevel").toString().trim());` +
  `h.update(String(c.spawnSync("docker",["images","-aq","--no-trunc"],{timeout:1e4}).stdout));console.log(h.digest("hex"))' 2>/dev/null`;
/** An untraced check's command, whose last line of output says whether it left files behind. No
 * trace says what it wrote, and a dependent step skips it only when it wrote nothing. Every
 * untraced check has it: a landed run finds the merge queue run's pass by the same command. */
const leavesFiles = (command: string) => {
  const line = command.indexOf("\n") + 1;
  return `${command.slice(0, line)}before=$(${checkoutDigest}); (${command.slice(line)}); code=$?; [ $code = 0 ] || exit $code; ` +
    `if [ -n "$before" ] && [ "$before" = "$(${checkoutDigest})" ]; then echo '${CIInternal.wroteNoFiles}'; else echo 'effect-ci: the check left files'; fi`;
};

/** Containers a run's checks use at once, unless the host is configured otherwise:
 * GitHub Free's concurrent-job limit, as for runs. */
export const defaultRunContainers = 20;
// Inside `.git`, like the evidence file: never part of a traced listing.
const planFile = ".git/effect-ci-plan.json";

/** One check the host forks: a project action, with the checks it must wait for. */
export interface PlannedCheck {
  /** What `effect-ci run <target>` selects: the action's export name. */
  readonly target: string;
  /** The host's step: the action's id, renamed only when it clashes with the host's own steps. */
  readonly stepId: string;
  /** Checks that run before this one: the project ordered them (`after`). */
  readonly after: ReadonlyArray<string>;
  readonly optional: boolean;
  /** A command it runs can't run under a tracer (`trace: false`), so the host runs it untraced. */
  readonly untraced?: true;
  /** The secrets its steps declare, prerequisites included: the host grants its `effect-ci run`
   * these and no others, and nothing else in its Container any. */
  readonly secrets: ReadonlyArray<string>;
  /** The untraced checks among its prerequisites: each runs first, as a check of its own, and its
   * `effect-ci run` doesn't run one again that the host saw pass in this run. */
  readonly prerequisites?: ReadonlyArray<string>;
  /** Here only because another check depends on it: a --force run leaves it to that check. */
  readonly prerequisite?: true;
  /** The most `memory` any of its steps asks for, prerequisites included: its Container's size. */
  readonly memory?: CI.StepOptions["memory"];
}

interface PlanNodeShape {
  readonly id: string;
  readonly dependencies: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  readonly optional?: boolean;
  readonly rollbackFor?: string;
  readonly always?: true;
  readonly selectable?: true;
  readonly approvals?: ReadonlyArray<unknown>;
  readonly condition?: CI.Condition;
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

/** Every secret a planned workflow declares: what the host grants a run of the whole workflow. */
export const planSecrets = (planned: unknown): ReadonlyArray<string> => {
  const nodes = (planned as { readonly plan?: { readonly plan?: { readonly nodes?: unknown } } } | undefined)?.plan?.plan?.nodes;
  if (!Array.isArray(nodes)) return [];
  const byId = new Map((nodes as ReadonlyArray<PlanNodeShape>).filter(node => typeof node?.id === "string").map(node => [node.id, node] as const));
  return declaredSecrets(byId, byId.keys());
};

/** In a project's dependency image (dependency-image.ts): the key it was installed for, and the
 * commands that run the project's own install scripts from its checkout. */
export const dependencyMarker = "/workspace/.effect-ci-dependencies";
export const dependencyScripts = "/workspace/.effect-ci-project-scripts";

/** `install` in a container that may have started from an installed-workspace snapshot
 * (@effect-ci/cloudflare's installCommandMarker first line): its node_modules are used
 * only when this checkout's install key, from every manifest and lockfile, Node and the
 * arch, is the one the snapshot recorded. Otherwise it installs; when the host allows it
 * (EFFECT_CI_INSTALLED_SNAPSHOT=write) it records the key and asks the host to save. */
export const installedSnapshotInstall = (install: string) => ["# effect-ci install", "(",
  // Outside the host's Linux workspace (a local run) it is the install alone.
  `[ -d /workspace ] && command -v sha256sum >/dev/null || { ${install}; exit $?; }`,
  // The host computed this commit's key and started its image: nothing to install. The project's own
  // scripts read its source, so they run on this checkout, never from the image.
  `if [ -n "\${EFFECT_CI_DEPENDENCY_KEY:-}" ]; then`,
  `  if [ -d node_modules ] && [ "$(cat ${dependencyMarker} 2>/dev/null)" = "$EFFECT_CI_DEPENDENCY_KEY" ]; then`,
  `    s=$(date +%s%3N); sh ${dependencyScripts} >&2 || exit $?`,
  "    echo \"dependencies: from the project's image, no install ($(( $(date +%s%3N) - s )) ms for its own scripts)\" >&2; exit 0",
  "  fi",
  "  EFFECT_CI_DEPENDENCY_REASON=\"the project's image didn't start\"",
  "fi",
  "echo \"dependencies: installing here: \${EFFECT_CI_DEPENDENCY_REASON:-this run has no project image}\" >&2",
  `k=$({ echo '${install.replaceAll("'", "'\\''")}'; node -v; uname -m;`,
  "for f in pnpm-lock.yaml pnpm-workspace.yaml package-lock.json npm-shrinkwrap.json yarn.lock bun.lock bun.lockb .npmrc; do [ -f \"$f\" ] && { echo \"$f\"; cat \"$f\"; }; done;",
  "find . -name package.json -not -path '*/node_modules/*' -not -path './.git/*' | LC_ALL=C sort | while read -r f; do echo \"$f\"; cat \"$f\"; done; } | sha256sum | cut -c1-64)",
  "if [ -d node_modules ] && [ \"$(cat /workspace/.effect-ci-installed 2>/dev/null)\" = \"$k\" ]; then echo \"installed workspace from snapshot ($k)\" >&2; exit 0; fi",
  "rm -f /workspace/.effect-ci-installed; s=$(date +%s%3N)",
  `${install} || exit $?`,
  "echo \"installed in $(( $(date +%s%3N) - s )) ms\" >&2",
  "[ \"\${EFFECT_CI_INSTALLED_SNAPSHOT:-}\" = write ] || exit 0",
  // The request carries node_modules' size (KiB): the host declines one over its limit.
  "n=$(find . -name node_modules -type d -prune -not -path './.git/*' -print0 | xargs -0 -r du -skc | tail -n 1 | cut -f1); echo \"installed workspace is ${n:-0} KiB\" >&2",
  "echo \"$k\" > /workspace/.effect-ci-installed && echo \"${n:-0}\" > /tmp/effect-ci-installed-snapshot",
  ")"].join("\n");

/** The host's own steps: they run in the run's own Container, never a check's. */
export const hostSteps: ReadonlySet<string> = new Set(["checkout", "project workflow", "planned checks"]);
const targetName = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/;
// A step id the host puts in a check's command (quoted) and its first comment line.
const selectableId = /^[a-zA-Z0-9][a-zA-Z0-9 :.,/@()_-]{0,127}$/;

/** Runs in the project's Container after install (`R` is the CLI, `GOALS` and `FLAGS`
 * the run's): the project's plan (`effect-ci plan --format=json`), and the action
 * each exported target (`effect-ci list`) selects, from that target's own plan. */
export const planScript = `import { exec } from "node:child_process"
const run = args => new Promise(resolve => exec(process.env.R + " " + args + " " + process.env.FLAGS + " --format=json",
  { maxBuffer: 64 * 1024 * 1024 }, (_error, stdout) => { try { resolve(JSON.parse(stdout)) } catch { resolve(undefined) } }))
const [plan, list] = await Promise.all([run("plan " + process.env.GOALS), run("list")])
const names = (list?.targets ?? []).filter(name => /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(name))
const targets = await Promise.all(names.map(async name => {
  const nodes = (await run("plan " + name))?.plan?.nodes ?? []
  const consumed = new Set(nodes.flatMap(node => node.dependencies))
  const roots = nodes.filter(node => !consumed.has(node.id))
  return [name, roots.length === 1 ? roots[0].id : undefined]
}))
process.stdout.write(JSON.stringify({ plan, targets: Object.fromEntries(targets.filter(([, id]) => id)) }))`;

/** The checks to fork from a project's plan (`planScript`'s output): the requested
 * goals (every action, without goals) that no other requested one runs on its way.
 * Each runs its own prerequisites in its own Container, as a GitHub job does, except the untraced
 * checks among them: no receipt replays one, so each is a check of its own that runs first. A
 * rollback runs only inside its own action's run. Undefined when there is no plan,
 * or a check is no target `effect-ci run` can select (its action isn't exported, nor an untraced step of its own). */
export const plannedChecks = (planned: unknown, goals: ReadonlyArray<string>, event?: CI.Event): ReadonlyArray<PlannedCheck> | undefined => {
  const { plan, targets = {} } = (planned ?? {}) as { readonly plan?: { readonly plan?: { readonly nodes?: unknown } }; readonly targets?: Record<string, unknown> };
  const nodes = plan?.plan?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  const byId = new Map<string, PlanNodeShape>();
  for (const node of nodes as ReadonlyArray<PlanNodeShape>) {
    if (typeof node?.id !== "string" || !Array.isArray(node.dependencies) || !Array.isArray(node.after)) return undefined;
    byId.set(node.id, node);
  }
  const names = new Map<string, string>();
  for (const [name, id] of Object.entries(targets))
    if (typeof id === "string" && targetName.test(name) && (!names.has(id) || name === id)) names.set(id, name);
  const closures = new Map<string, ReadonlySet<string>>();
  const closure = (id: string): ReadonlySet<string> => {
    let found = closures.get(id);
    if (found) return found;
    const seen = new Set<string>();
    const visit = (next: string) => {
      if (seen.has(next)) return;
      seen.add(next);
      for (const dependency of byId.get(next)?.dependencies ?? []) visit(dependency);
    };
    visit(id);
    closures.set(id, found = seen);
    return found;
  };
  const byName = new Map([...names].map(([id, name]) => [name, id] as const));
  // The plan lists every step with its `CI.when` condition; `effect-ci run <target>` runs
  // a target whatever its condition. A step whose condition this run's event fails (a
  // deploy on a branch or a merge-queue candidate) is no check here: the workflow skips it.
  const skipped = (id: string) => !!event && !!byId.get(id)?.condition && !CIInternal.matchesCondition(byId.get(id)!.condition!, event);
  const requested = (goals.length ? goals.map(goal => byName.get(goal) ?? goal) : [...byId.keys()])
    .filter(id => byId.has(id) && !byId.get(id)!.rollbackFor && !skipped(id));
  const leaves = requested.filter(id => !requested.some(other => other !== id && closure(other).has(id)));
  const stepId = (id: string) => hostSteps.has(id) ? `${id} (check)` : id;
  // Its export name, or the id of a step that isn't exported (`const test = CI.step(…)`).
  const target = (id: string) => names.get(id) ?? (byId.get(id)?.selectable && selectableId.test(id) && !byName.has(id) ? id : undefined);
  if (!leaves.length || leaves.some(id => target(id) === undefined)) return undefined;
  // A CI.always step runs every time and an approval is asked where its step runs: both stay in the
  // dependent's Container, as does a step no `effect-ci run` can select (one a step's body creates).
  const forked = (id: string) => {
    const node = byId.get(id)!;
    return target(id) !== undefined && !hostSteps.has(id) && !node.rollbackFor && !node.always && !node.approvals?.length && !skipped(id) &&
      !!node.commands?.some(command => command?.trace === false);
  };
  const prerequisitesOf = (id: string) => [...closure(id)].filter(other => other !== id && byId.has(other) && forked(other));
  const added = [...new Set(leaves.flatMap(prerequisitesOf))].filter(id => !leaves.includes(id));
  const checks = [...added, ...leaves];
  return checks.map(id => {
    const own = closure(id);
    const prerequisites = prerequisitesOf(id);
    const waits = new Set([...own].flatMap(node => byId.get(node)?.after ?? []).filter(node => !own.has(node)));
    // Never one that depends on this check itself.
    const after = checks.filter(other => other !== id && (prerequisites.includes(other) ||
      !closure(other).has(id) && [...closure(other)].some(node => waits.has(node))));
    // Its whole run (prerequisites included) is one traced process on the host, and fspy can't
    // trace inside a trace: one `trace: false` command makes the check untraced.
    const untraced = [...own].some(node => byId.get(node)?.commands?.some(command => command?.trace === false));
    return { target: target(id)!, stepId: stepId(id), after: after.map(stepId), optional: byId.get(id)!.optional === true,
      ...(untraced ? { untraced: true as const } : {}), ...(prerequisites.length ? { prerequisites } : {}),
      ...(added.includes(id) ? { prerequisite: true as const } : {}), secrets: declaredSecrets(byId, own),
      ...(largestMemory(byId, own) ? { memory: largestMemory(byId, own) } : {}) };
  });
};

/** A plan that failed with CI_IMAGE_REQUIRED fails its step with the same message: the host's
 * inRequiredImage reads it and runs the whole run again in that image. */
export class PlanImageRequired extends Data.TaggedError("PlanImageRequired")<{ readonly message: string }> {}
const planError = (planned: unknown) =>
  (planned as { readonly plan?: { readonly error?: { readonly message?: unknown } } } | undefined)?.plan?.error?.message;
export const imageRequired = (planned: unknown): Effect.Effect<void, PlanImageRequired> => {
  const message = planError(planned);
  return typeof message === "string" && message.includes("CI_IMAGE_REQUIRED:") ? Effect.fail(new PlanImageRequired({ message })) : Effect.void;
};

/** Where the host checks a run's commit out (the runner's default target directory). */
export const checkoutDirectory = "/workspace/repository";
// Inside `.git`, like the plan: never part of a traced listing.
const planTraceFile = ".git/effect-ci-plan-trace.json";
const tracer = "/usr/local/bin/effect-ci-trace";

/** A check's exact command, as the host runs it, and its folder: what `reuse` looks up. */
export interface CheckCommand {
  readonly stepId: string;
  readonly command: string;
  readonly cwd: string;
}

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
  /** The run's commit, and whether the host saw exactly this check command pass on it in this run, or
   * in the merge queue run that landed it, and leave no files: a dependent check doesn't run it again. */
  readonly passed?: { readonly commit: string; readonly lookup: (check: CheckCommand) => Promise<boolean> };
  /** Frees a check's Container once its step ends, passed, failed or cancelled: nothing reads it
   * after its last command, and it is billed until it stops. Undefined: it stops on its own once
   * its Object goes idle (~26 s). Never throws. */
  readonly releaseCheck?: (stepId: string) => Promise<void>;
  /** The commit as each check checks it out, in its own Container: the run needs no checkout of its
   * own unless its plan falls back to a Container. Undefined: checks share the run's checkout. */
  readonly checkout?: CI.Workspace;
  /** Frees the run's own Container once a plan that needed one is made. Never throws. */
  readonly releasePlan?: () => Promise<void>;
  /** The checks an earlier run planned from the same inputs, asked before the planner's
   * Container is prepared; and where a fresh plan is saved, with the trace of what it read. */
  readonly plans?: {
    readonly lookup: () => Promise<ReadonlyArray<PlannedCheck> | undefined>;
    readonly save: (checks: ReadonlyArray<PlannedCheck>, trace: string, cwd: string) => Promise<unknown>;
  } | undefined;
  /** Plans the project with no Container (plan-isolate.ts): planScript's output and what it read, or
   * why it can't (the host then plans in a Container, and the run says so). */
  readonly planInIsolate?: ((goals: ReadonlyArray<string>, workflowPath: string) => Promise<SandboxPlan | { readonly refused: string }>) | undefined;
}

export interface SandboxPlan {
  readonly planned: unknown;
  readonly reads: ReadonlyArray<string>;
  readonly dirs: ReadonlyArray<string>;
  /** The goals it planned: the run's, or an empty ci.ts's usual scripts. */
  readonly goals: ReadonlyArray<string>;
  /** An earlier commit's plan: this one changed nothing it read. */
  readonly reused?: true;
}

/** Host chooses checkout/root; authored workflow discovery and execution happen
 * only in unprivileged workspaces through the same CLI used locally.
 *
 * With `containers`, the host runs each check: `project workflow` plans the project
 * in a Container (`effect-ci plan --format=json`) and each planned check runs in
 * its own Container from the run's image, with its own checkout, up to
 * `containers` at once. A plan the CLI can't make runs the whole workflow there,
 * as one action. Without `containers`, the whole workflow is one action. */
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
  const install = (repository: CI.Workspace) => Effect.gen(function* () {
    const workspace = root === "." ? repository : repository.directory(root);
    const packageJson = yield* workspace.readFile("package.json");
    const own = packageJson === undefined ? undefined : yield* CI.packageManagerOf(workspace).pipe(Effect.orElseSucceed(() => undefined));
    if (own) return yield* workspace.exec(installedSnapshotInstall(CI.lockedInstall[own]), { [CIInternal.uncached]: true });
    if (root === "." && packageJson !== undefined) return yield* workspace.exec(installedSnapshotInstall(CI.lockedInstall[yield* CI.packageManagerOf(workspace)]), { [CIInternal.uncached]: true });
    // A subdirectory without its own lockfile installs from the repository root's
    // lockfile, as a root `pnpm install` on ubuntu-latest would give it. pnpm narrows
    // that to the project's workspace closure (`{dir}...`; a bare `./dir...` path
    // selector drops the dependencies) plus the root's own dependencies, which it
    // always links. A directory with no package.json resolves modules through the
    // root, so it gets the root's closure.
    if (root === "." || (yield* repository.readFile("package.json")) === undefined) return workspace;
    const manager = yield* CI.packageManagerOf(repository).pipe(Effect.orElseSucceed(() => undefined));
    if (!manager) return workspace;
    yield* repository.exec(installedSnapshotInstall(manager !== "pnpm" ? CI.lockedInstall[manager]
      : `pnpm install --frozen-lockfile --filter '{${packageJson === undefined ? "." : `./${root}`}}...'`), { [CIInternal.uncached]: true });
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
  const reporting = report !== undefined && !targets.length && !force;
  const evidenceFile = root === "." ? hostEvidenceFile : `${root.split("/").map(() => "..").join("/")}/${hostEvidenceFile}`;

  // Approved gates answer only their own step (EFFECT_CI_APPROVAL_<STEP>=true), bound to its request.
  // A check's first line names it: the branch coordinator labels its decisions with it.
  const goalsCommand = (goals: ReadonlyArray<string>, check: boolean, named: boolean, approved: ReadonlyArray<HostApproval>,
    untraced = false) => {
    const command = [...(check ? [`# effect-ci run ${goals.join(" ")}\n`] : []), ...cli,
      ...(reporting ? [`rm -f ${evidenceFile};`, `EFFECT_CI_HOST_EVIDENCE="$PWD/${evidenceFile}"`] : []),
      ...(named ? [`EFFECT_CI_TRUSTED_EVIDENCE=${trustedEvidencePath}`] : []),
      ...(check ? [checkRunMarker] : []),
      ...(untraced ? [CIInternal.untracedCheckMarker] : []),
      "EFFECT_CI_HOSTED_APPROVALS=1 EFFECT_CI_HOST_WORKSPACE=1",
      ...approvalVariables(approved),
      "$r run", ...goals.map(goal => targetName.test(goal) ? goal : quote(goal)), ...flags,
      "--format=text"].join(" ");
    return check && untraced ? leavesFiles(command) : command;
  };

  /** Run `goals` with the CLI in `workspace`, answering approvals, and report its passing checks.
   * Its one `effect-ci run` command is granted `secrets`: the host gives it those and no others. */
  const runGoals = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean, secrets: ReadonlyArray<string>, untraced = false,
    passed?: ReadonlyArray<string>) => {
    // Approval checkpoints this call took: released when it ends, whether the step was
    // approved and ran, was rejected, or failed. The container may resume from one until then.
    const held: Array<CI.WorkspaceCheckpointHandle> = [];
    const release = Effect.promise(async () => {
      for (const handle of held.splice(0)) await options.releaseCheckpoint?.(handle).catch(() => undefined);
    });
    return Effect.ensuring(runGoalsHolding(workspace, goals, check, held, secrets, untraced, passed), release);
  };
  const runGoalsHolding = (workspace: CI.Workspace, goals: ReadonlyArray<string>, check: boolean,
    held: Array<CI.WorkspaceCheckpointHandle>, secrets: ReadonlyArray<string>, untraced: boolean, passedSteps: ReadonlyArray<string> = []) => Effect.gen(function* () {
    // Evidence from receipts this host signed and verified. The CLI reads it once at
    // startup, before any project module, and reuses a check only when
    // this checkout still has every input it names. A check's command is the same on
    // every commit (its supersede key), so it always names the file.
    const evidence = trusted && !force ? yield* Effect.promise(trusted) : undefined;
    const body = JSON.stringify(evidence ?? []);
    if (body.includes("EFFECT_CI_EOF")) throw new Error("Unexpected evidence");
    const named = evidence !== undefined && (check || evidence.length > 0);
    const writeEvidence = (target: CI.Workspace) => named
      ? target.exec(`cat > ${trustedEvidencePath} <<'EFFECT_CI_EOF'\n${body}\nEFFECT_CI_EOF`, { diagnostic: true })
      : Effect.succeed(target);
    yield* writeEvidence(workspace);
    const command = (approved: ReadonlyArray<HostApproval>) => goalsCommand(goals, check, named, approved, untraced);
    // The project's workflow asked CI.Approval, which the workspace CLI cannot
    // answer. The host asks its own approval (the run's event stream, so
    // `effect-ci push` can prompt; the approval route; Slack), like a GitHub
    // environment gate. The workspace is checkpointed so no container is held
    // while it waits, and restored to run again with that one step approved.
    // Rejection fails the run.
    const attempt = (target: CI.Workspace, approved: ReadonlyArray<HostApproval>): Effect.Effect<CI.Workspace, unknown, any> =>
      target.exec(command(approved), { [CIInternal.grantedSecrets]: secrets,
        // Always the host's own answer, empty when nothing passed: no secret or event of that name is left to stand in for it.
        [CIInternal.hostEnvironment]: { EFFECT_CI_PASSED_STEPS: passedSteps.length ? JSON.stringify({ commit: options.passed!.commit, steps: passedSteps }) : "" } }).pipe(Effect.catchIf(
        (error): error is CI.CommandError => error instanceof CI.CommandError && error.exitCode === approvalExitCode &&
          approvalRequestOf(error) !== undefined,
        error => Effect.gen(function* () {
          const request = approvalRequestOf(error)!;
          const next = nextApproval(approved, request);
          if (!next) return yield* Effect.fail(error);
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
  /** Plans the project here; a plan the CLI can't make (an older CLI, a broken
   * workflow) runs the whole workflow here instead, so its error is the one shown. */
  const project = CI.step<{ readonly checks?: ReadonlyArray<PlannedCheck>; readonly checkedOut?: true; readonly notice?: string }>("project workflow", function* () {
    const planning = (yield* CI.executionMode) === "plan";
    // Planned with no Container: this commit's manifest (plan-manifest.ts), usually made at push. A
    // project the sandbox refuses may still have an earlier run's Container plan of the same inputs.
    const sandboxed: Promise<SandboxPlan | { readonly refused: string }> | undefined = !fanOut || planning ? undefined
      : root !== "." ? Promise.resolve({ refused: `the project is in ${root}, not the repository's root` })
      : options.planInIsolate?.(targets, workflow ?? ".agents/ci.ts").catch(error => ({ refused: error instanceof Error ? error.message : String(error) }))
        ?? Promise.resolve({ refused: "this host has no plan sandbox" });
    const isolated = sandboxed && (yield* Effect.promise(() => sandboxed));
    if (isolated && !("refused" in isolated)) {
      // Its CI.image, first: the host starts the run again in it.
      yield* imageRequired(isolated.planned);
      const checks = plannedChecks(isolated.planned, isolated.goals, options.event);
      const reused = isolated.reused ? { notice: "↺ plan  reused" } : {};
      if (!checks?.length) {
        // It exports no step to run on its own: it runs whole, with nothing left to plan.
        yield* Effect.logInfo("planned with no Container: no check is an exported step, so the whole workflow runs here");
        const repository = yield* checkout;
        yield* runGoals(yield* install(repository), isolated.goals, false, planSecrets(isolated.planned));
        return reused;
      }
      yield* Effect.logInfo(`planned ${checks.length} checks with no Container`);
      return { checks, ...reused };
    }
    const cached = isolated && options.plans ? yield* Effect.promise(() => options.plans!.lookup().catch(() => undefined)) : undefined;
    if (cached?.length) return { checks: cached, notice: "↺ plan  reused" };
    // Never silent: planning here costs a checkout and a Container on every push (4-9 s).
    const notice = isolated ? `planned in a Container, not the sandbox: ${isolated.refused}` : undefined;
    if (notice) yield* Effect.logWarning(notice);
    const noticed = notice ? { notice } : {};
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
      const traceFile = root === "." ? planTraceFile : `${root.split("/").map(() => "..").join("/")}/${planTraceFile}`;
      // As the host workspace, as each check's `effect-ci run` is: a local run's `git status`
      // reads every file, and the traced plan would depend on the whole tree.
      const planCommand = [...cli, `R="$r" GOALS='${goals.join(" ")}' FLAGS='${planFlags}' EFFECT_CI_HOST_WORKSPACE=1`,
        `node --input-type=module > ${written} <<'EFFECT_CI_PLAN' || true\n${planScript}\nEFFECT_CI_PLAN`].join(" ");
      // Traced, so a later commit that changed none of what planning read reuses the plan.
      const traced = options.plans
        ? `rm -f ${written} ${traceFile}; if [ -x ${tracer} ]; then EFFECT_CI_TRACED=1 ${tracer} ${traceFile} /bin/sh -c ${quote(planCommand)} || ` +
          `{ rm -f ${traceFile}; /bin/sh -c ${quote(planCommand)}; }; else /bin/sh -c ${quote(planCommand)}; fi`
        : `rm -f ${written}; ${planCommand}`;
      const planIn = (workspace: CI.Workspace) => Effect.gen(function* () {
        yield* workspace.exec(traced, { [CIInternal.uncached]: true });
        const text = yield* repository.readFile(planFile).pipe(Effect.orElseSucceed(() => undefined));
        return text ? yield* Effect.try(() => JSON.parse(text) as unknown).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
      });
      // The CLI brings its own @effect-ci/ci and effect, so most workflows plan before any
      // install (seconds, not the install's minute). One that imports the project's own
      // dependencies fails to load; it plans again once they are installed.
      let plan = yield* planIn(unInstalled);
      // The workflow runs in a CI.image: fail now, so the host starts the run again in that image,
      // before anything runs in this one (host-images.ts).
      yield* imageRequired(plan);
      if (!plannedChecks(plan, goals, options.event)) plan = yield* planIn(installed = yield* install(repository));
      yield* imageRequired(plan);
      const checks = plannedChecks(plan, goals, options.event);
      declared = planSecrets(plan);
      if (checks?.length) {
        const trace = options.plans ? yield* repository.readFile(planTraceFile).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
        // No landing plan from here: this plan is the merge-queue handler's, and a CI.on workflow gives the
        // default branch's push another handler (its deploy). The landed run plans for its own event; its
        // checks still replay this run's receipts.
        if (trace) yield* Effect.promise(() => options.plans!.save(checks, trace, unInstalled.cwd).catch(() => undefined));
        return { checks, checkedOut: true, ...noticed };
      }
    }
    yield* runGoals(installed ?? (yield* install(repository)), goals, false, declared);
    return noticed;
  });
  /** One planned check, in its own Container: a fresh checkout of the commit in the
   * run's image, its install, then `effect-ci run <target>`. */
  const checks = new Map<string, Effect.Effect<unknown, unknown, any>>();
  /** A check's exact command and folder: how the host finds its pass. */
  const checkCommand = (check: PlannedCheck): CheckCommand => ({ stepId: check.stepId,
    command: goalsCommand([check.target], true, trusted !== undefined && !force, [], check.untraced),
    cwd: root === "." ? checkoutDirectory : `${checkoutDirectory}/${root}` });
  /** The check's prerequisites the host saw pass in this run. Asked once they ran; no answer is no evidence. */
  const passedPrerequisites = async (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>) => {
    if (!options.passed || force) return [];
    const passed = await Promise.all((check.prerequisites ?? []).map(async id => {
      const prerequisite = all.get(id);
      return prerequisite && await options.passed!.lookup(checkCommand(prerequisite)).catch(() => false) ? [id] : [];
    }));
    return passed.flat();
  };
  const checkAction = (check: PlannedCheck, all: ReadonlyMap<string, PlannedCheck>): Effect.Effect<unknown, unknown, any> => {
    let action = checks.get(check.stepId);
    if (action) return action;
    const step = CI.step<{ readonly check: string }>(check.stepId, function* () {
      for (const before of check.after) {
        const previous = all.get(before);
        if (previous) yield* checkAction(previous, all);
      }
      if ((yield* CI.executionMode) !== "plan" && options.reuse && !force) {
        // Its last pass on this branch read nothing this commit changed: no Container, checkout or install.
        if (yield* Effect.promise(() => options.reuse!(checkCommand(check)).catch(() => false))) {
          yield* Effect.logInfo(`${check.stepId}: passed on an earlier commit, inputs unchanged, reused`);
          return { check: check.target };
        }
      }
      if ((yield* CI.executionMode) === "plan") { if (!options.checkout) yield* checkout; return { check: check.target }; }
      const release = Effect.promise(() => options.releaseCheck?.(check.stepId).catch(() => undefined) ?? Promise.resolve());
      yield* Effect.ensuring(Effect.gen(function* () {
        const repository = options.checkout ?? (yield* checkout);
        const workspace = yield* install(repository);
        const passed = yield* Effect.promise(() => passedPrerequisites(check, all));
        yield* runGoals(workspace, [check.target], true, check.secrets, check.untraced, passed);
      }), release);
      return { check: check.target };
    }, check.memory ? { memory: check.memory } : {});
    action = check.optional ? CI.optional(step) : step;
    checks.set(check.stepId, action);
    return action;
  };
  return {
    workflow: CI.workflow("hosted-ci", function* () {
      const found = yield* project;
      // No checks: the plan's Container ran the whole workflow, and is done too.
      if (options.checkout && (found.checkedOut || !found.checks)) yield* Effect.promise(() => options.releasePlan?.().catch(() => undefined) ?? Promise.resolve());
      if (!found.checks) return;
      // A --force run takes no evidence, so each check runs its own prerequisites, once.
      const planned = { checks: force ? found.checks.filter(check => !check.prerequisite) : found.checks };
      const all = new Map(planned.checks.map(check => [check.stepId, check] as const));
      // Every check runs to its end, as GitHub runs every job: a failed or cancelled
      // check doesn't stop the others (a newer commit's run may be waiting for one).
      // Then the run fails with the first check that failed.
      yield* Effect.forEach(planned.checks, check => Effect.exit(checkAction(check, all)),
        { concurrency: Math.max(1, options.containers ?? defaultRunContainers), discard: true });
      yield* Effect.forEach(planned.checks, check => checkAction(check, all), { discard: true });
    }),
  };
}
