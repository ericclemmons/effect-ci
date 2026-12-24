type Environment = Readonly<Record<string, string | undefined>>;

export const instanceTypes = ["lite", "standard-1", "standard-2", "standard-3", "standard-4"] as const;
export type InstanceType = (typeof instanceTypes)[number];

export interface StandaloneProfile {
  readonly profile: "standalone";
  readonly name: string;
  readonly root: string;
  readonly artifactsNamespace: string;
  /** Digest-pinned image in your account's Cloudflare registry. */
  readonly image?: string;
  /** Opt-in workspace Dockerfile (built locally by Alchemy). Without it or
   * `image`, runs use the Cloudflare-managed `cloudflare/debian-trixie` image. */
  readonly dockerfile?: string;
  /** Container size for each run. */
  readonly instance?: InstanceType;
  /** Maximum concurrently running Workflow runs. */
  readonly maxRuns: number;
  /** Containers one run's checks use at once: each check runs in its own. */
  readonly runContainers: number;
  /** Check Containers all runs use at once: the bill's hard ceiling. */
  readonly maxContainers: number;
  /** Space-separated refs whose runs may receive deploy credentials. */
  /** Undefined: each repository's default branch. */
  readonly deployRefs?: string;
}

/** Deployment-time choices only. No credentials here. `standalone` (the
 * default) is the Artifacts-only self-host. `demo` is this repository's
 * complete host: GitHub App, connected services and demo Workers. */
export function hostProfile(env: Environment): { profile: "demo" } | StandaloneProfile {
  const profile = env.EFFECT_CI_PROFILE || "standalone";
  if (profile === "demo") return { profile };
  if (profile !== "standalone") throw Error("EFFECT_CI_PROFILE must be standalone or demo");
  const name = env.EFFECT_CI_WORKER_NAME || "effect-ci";
  const root = env.EFFECT_CI_PROJECT_ROOT || ".";
  if (!/^[a-z][a-z0-9-]{0,48}[a-z0-9]$/.test(name))
    throw Error("Use a lowercase Worker name of 2–50 letters, numbers or hyphens");
  if (
    root !== "." &&
    (root.startsWith("/") ||
      /[\\\x00-\x20\x7f]/.test(root) ||
      root.split("/").some((part) => !part || part === "." || part === ".."))
  )
    throw Error("Use a relative project root without traversal");
  // Repositories pushed with `effect-ci push` live in a namespace named after the host.
  const artifactsNamespace = env.EFFECT_CI_ARTIFACTS_NAMESPACE || name;
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(artifactsNamespace))
    throw Error("Use a lowercase Artifacts namespace of 1–63 letters, numbers, hyphens or underscores");
  // Unset: a custom 4 vCPU / 4 GiB / 10 GB Container, CPU parity with a public GitHub
  // `ubuntu-latest` runner. Memory is billed on what a Container is given, and effect-ci's
  // own heaviest check peaks near 2.8 GiB, so 4 GiB costs 29% less a push than standard-4's
  // 12 GiB. A step that needs more gets `CI.container` around it; a named type here overrides the default.
  const instance = env.EFFECT_CI_INSTANCE_TYPE as InstanceType | undefined || undefined;
  if (instance && !instanceTypes.includes(instance))
    throw Error(`EFFECT_CI_INSTANCE_TYPE must be one of ${instanceTypes.join(", ")}`);
  // GitHub Free's concurrent-job limit for standard hosted runners. Further pushes queue.
  const maxRuns = Number(env.EFFECT_CI_MAX_RUNS || "20");
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100)
    throw Error("EFFECT_CI_MAX_RUNS must be an integer from 1 to 100");
  // A run's checks each run in a Container of their own, this many at once (GitHub Free's 20 jobs).
  const runContainers = Number(env.EFFECT_CI_RUN_CONTAINERS || "20");
  if (!Number.isInteger(runContainers) || runContainers < 1 || runContainers > 100)
    throw Error("EFFECT_CI_RUN_CONTAINERS must be an integer from 1 to 100");
  // Check Containers all runs use at once, GitHub Free's 20 concurrent jobs: the most a host bills
  // at a time (about $3/h at 4 vCPU and 4 GiB, busy). Further checks wait for a slot.
  const maxContainers = Number(env.EFFECT_CI_MAX_CONTAINERS || "20");
  if (!Number.isInteger(maxContainers) || maxContainers < 1 || maxContainers > 1000)
    throw Error("EFFECT_CI_MAX_CONTAINERS must be an integer from 1 to 1000");
  const deployRefs = env.EFFECT_CI_DEPLOY_REFS?.trim();
  if (deployRefs && !deployRefs.split(/\s+/).filter(Boolean).every(ref => /^refs\/heads\/[^\s]{1,200}$/.test(ref)))
    throw Error("EFFECT_CI_DEPLOY_REFS must be space-separated refs/heads/<branch> refs");
  const dockerfile = env.EFFECT_CI_DOCKERFILE;
  const image = env.EFFECT_CI_WORKSPACE_IMAGE;
  if (dockerfile && image) throw Error("Set EFFECT_CI_DOCKERFILE or EFFECT_CI_WORKSPACE_IMAGE, not both");
  return { profile, name, root, artifactsNamespace, ...(instance ? { instance } : {}), maxRuns, runContainers, maxContainers, ...(deployRefs ? { deployRefs } : {}),
    ...(image ? { image } : {}), ...(dockerfile ? { dockerfile } : {}) };
}
