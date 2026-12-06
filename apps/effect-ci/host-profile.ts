type Environment = Readonly<Record<string, string | undefined>>;

export const instanceTypes = ["lite", "standard-1", "standard-2", "standard-3", "standard-4"] as const;
export type InstanceType = (typeof instanceTypes)[number];

export interface StandaloneProfile {
  readonly profile: "standalone";
  readonly name: string;
  readonly root: string;
  readonly artifactsNamespace: string;
  /** Prebuilt image reference. Deploys without local Docker. */
  readonly image?: string;
  /** The workspace Dockerfile. Defaults to the extensible `Dockerfile.workspace`. */
  readonly dockerfile: string;
  /** Container size for each run. */
  readonly instance: InstanceType;
  /** Maximum concurrently running Workflow runs, which bounds running containers. */
  readonly maxRuns: number;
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
  const instance = (env.EFFECT_CI_INSTANCE_TYPE || "standard-1") as InstanceType;
  if (!instanceTypes.includes(instance))
    throw Error(`EFFECT_CI_INSTANCE_TYPE must be one of ${instanceTypes.join(", ")}`);
  const maxRuns = Number(env.EFFECT_CI_MAX_RUNS || "2");
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100)
    throw Error("EFFECT_CI_MAX_RUNS must be an integer from 1 to 100");
  const dockerfile = env.EFFECT_CI_DOCKERFILE || "./Dockerfile.workspace";
  const image = env.EFFECT_CI_WORKSPACE_IMAGE;
  return { profile, name, root, artifactsNamespace, dockerfile, instance, maxRuns, ...(image ? { image } : {}) };
}
