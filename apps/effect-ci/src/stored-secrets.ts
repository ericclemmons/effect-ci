// How `ci secrets` stores a secret on the host. The CLI reads this file too, so it uses nothing that only Workers have.

export const secretPrefix = "EFFECT_CI_SECRET_";
/** What says that a host reads secrets in this form: an older one would hand its steps the whole text (secrets.ts). */
export const secretForm = "hosts";
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** The host's own deploy proxy answers these (deployment-proxy.ts): no secret can claim them. */
export const reservedHosts: ReadonlySet<string> = new Set(["api.cloudflare.com", "registry.cloudflare.com"]);
export const isHostName = (host: string): boolean => hostname.test(host);

/** One secret, as `ci secrets` stores it. */
export interface StoredSecret { readonly value: string; readonly hosts: ReadonlyArray<string> }

/** Undefined for anything `ci secrets` didn't write: no step gets that, not even its placeholder. */
export const storedSecret = (text: unknown): StoredSecret | undefined => {
  let read: Partial<StoredSecret> | null;
  try { read = typeof text === "string" ? JSON.parse(text) as Partial<StoredSecret> | null : null; } catch { return undefined; }
  if (typeof read?.value !== "string" || !read.value || !Array.isArray(read.hosts)) return undefined;
  const hosts = read.hosts.filter(host => typeof host === "string" && isHostName(host) && !reservedHosts.has(host));
  return hosts.length && hosts.length === read.hosts.length ? { value: read.value, hosts } : undefined;
};

/** Every secret `ci secrets` stored on this host, by name. */
export const storedSecrets = (environment: object): Record<string, StoredSecret> =>
  Object.fromEntries(Object.entries(environment).flatMap(([key, text]) => {
    const name = key.slice(secretPrefix.length), secret = key.startsWith(secretPrefix) && /^[A-Z_][A-Z0-9_]*$/.test(name) ? storedSecret(text) : undefined;
    return secret ? [[name, secret]] : [];
  }));
