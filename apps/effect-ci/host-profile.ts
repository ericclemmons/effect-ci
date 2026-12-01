type Environment = Readonly<Record<string, string | undefined>>;

/** Deployment-time choices only. The complete host uses demo; standalone retains
 * the reduced portable entrypoint. No credentials here. */
export function hostProfile(
  env: Environment,
): { profile: "demo" } | { profile: "standalone"; name: string; root: string; artifactsNamespace: string; image?: string } {
  const profile = env.EFFECT_CI_PROFILE ?? "demo";
  if (profile === "demo") return { profile };
  if (profile !== "standalone") throw Error("EFFECT_CI_PROFILE must be standalone or demo");
  const name = env.EFFECT_CI_WORKER_NAME ?? "effect-ci";
  const root = env.EFFECT_CI_PROJECT_ROOT ?? ".";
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
  const artifactsNamespace = env.EFFECT_CI_ARTIFACTS_NAMESPACE ?? name;
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(artifactsNamespace))
    throw Error("Use a lowercase Artifacts namespace of 1–63 letters, numbers, hyphens or underscores");
  const image = env.EFFECT_CI_WORKSPACE_IMAGE;
  return { profile, name, root, artifactsNamespace, ...(image ? { image } : {}) };
}
