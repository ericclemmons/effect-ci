// Least privilege for the operator's secrets (EFFECT_CI_SECRET_<NAME>, host-secrets.ts): what one
// command the host runs gets. Pure, so a test reads it without a Worker.

/** The deploy token's name: a workflow asks for it with CI.env, like any other secret. */
export const deployTokenName = "CLOUDFLARE_API_TOKEN";

/** The secrets one command gets, each listed in EFFECT_CI_ENV (the allowlist CI.env reads). Of the others it asks for, the
 * names only: those this run may not have (`withheld`), those whose list of hosts can't be read (`unreadable`, secret-proxy.ts),
 * and those nobody set. `CI.optional` lets a step run without the last. */
export const grantedSecrets = (secrets: Record<string, string>, granted: ReadonlyArray<string>, withheld: (name: string) => boolean, unreadable: ReadonlyArray<string> = []): Record<string, string> => {
  const has = (name: string) => Object.hasOwn(secrets, name) && !!secrets[name] && !unreadable.includes(name);
  const names = [...new Set(granted)].sort(), given = names.filter(has), rest = names.filter(name => !has(name) && !unreadable.includes(name));
  const list = (key: string, of: ReadonlyArray<string>) => of.length ? { [key]: of.join(",") } : {};
  return { ...Object.fromEntries(given.map(name => [name, secrets[name]!])), ...list("EFFECT_CI_ENV", given),
    ...list("EFFECT_CI_ENV_UNREADABLE_HOSTS", names.filter(name => unreadable.includes(name))),
    ...list("EFFECT_CI_ENV_WITHHELD", rest.filter(withheld)), ...list("EFFECT_CI_ENV_UNSET", rest.filter(name => !withheld(name))) };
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
