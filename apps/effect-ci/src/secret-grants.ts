// Least privilege for the operator's secrets (EFFECT_CI_SECRET_<NAME>, host-secrets.ts): what one
// command the host runs gets. Pure, so a test reads it without a Worker.

/** The deploy token's name: a workflow declares it with Config.Redacted, like any other secret. */
export const deployTokenName = "CLOUDFLARE_API_TOKEN";

/** The secrets one command gets, each listed in EFFECT_CI_ENV (the names a workflow must read as secrets). */
export const grantedSecrets = (secrets: Record<string, string>, granted: ReadonlyArray<string>): Record<string, string> => {
  const names = [...new Set(granted)].filter(name => Object.hasOwn(secrets, name) && secrets[name]).sort();
  return names.length ? { ...Object.fromEntries(names.map(name => [name, secrets[name]!])), EFFECT_CI_ENV: names.join(",") } : {};
};

/** Whether the command may get the run's deploy token, so whether the host mints one for it. */
export const grantsDeployToken = (granted: ReadonlyArray<string>): boolean => granted.includes(deployTokenName);

/** The host's own deploy credentials (`HOST_*`, infrastructure.ts selfDeploySecrets): only a run of a
 * commit the host landed on its default branch gets them, like the deploy token. A branch's
 * workflow that asks for one gets nothing. */
export const landedOnly = (name: string): boolean => name.startsWith("HOST_");

/** Whether the host must look up if the run is landed before it grants these. */
export const needsLanded = (granted: ReadonlyArray<string>): boolean => grantsDeployToken(granted) || granted.some(landedOnly);

/** The operator's secrets a run may get: without `HOST_*` unless it is landed. */
export const runSecrets = (secrets: Record<string, string>, landed: boolean): Record<string, string> =>
  landed ? secrets : Object.fromEntries(Object.entries(secrets).filter(([name]) => !landedOnly(name)));
