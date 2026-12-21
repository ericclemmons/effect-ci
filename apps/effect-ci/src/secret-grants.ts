// Least privilege for the operator's secrets (EFFECT_CI_SECRET_<NAME>, host-secrets.ts): what one
// command the host runs gets. Pure, so a test reads it without a Worker.

/** The deploy token's name: a workflow asks for it with CI.env, like any other secret. */
export const deployTokenName = "CLOUDFLARE_API_TOKEN";

/** The secrets one command gets, each listed in EFFECT_CI_ENV (the allowlist CI.env reads). */
export const grantedSecrets = (secrets: Record<string, string>, _granted: ReadonlyArray<string>): Record<string, string> => {
  const names = [...Object.keys(secrets), deployTokenName].filter(name => secrets[name]);
  return names.length ? { ...secrets, EFFECT_CI_ENV: names.join(",") } : { ...secrets };
};

/** Whether the command may get the run's deploy token, so whether the host mints one for it. */
export const grantsDeployToken = (_granted: ReadonlyArray<string>): boolean => true;
