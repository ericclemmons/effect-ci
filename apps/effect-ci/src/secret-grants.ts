// Least privilege for the operator's secrets (EFFECT_CI_SECRET_<NAME>, host-secrets.ts): what one
// command the host runs gets. Pure, so a test reads it without a Worker.

/** The deploy token's name: a workflow asks for it with CI.env, like any other secret. */
export const deployTokenName = "CLOUDFLARE_API_TOKEN";

/** The secrets one command gets, each listed in EFFECT_CI_ENV (the allowlist CI.env reads). */
export const grantedSecrets = (secrets: Record<string, string>, granted: ReadonlyArray<string>): Record<string, string> => {
  const names = [...new Set(granted)].filter(name => Object.hasOwn(secrets, name) && secrets[name]).sort();
  return names.length ? { ...Object.fromEntries(names.map(name => [name, secrets[name]!])), EFFECT_CI_ENV: names.join(",") } : {};
};

/** Whether the command may get the run's deploy token, so whether the host mints one for it. */
export const grantsDeployToken = (granted: ReadonlyArray<string>): boolean => granted.includes(deployTokenName);
