// Workflow secrets that never enter the container. The operator lists the hosts a secret is
// for (`EFFECT_CI_SECRET_HOSTS_GITHUB_TOKEN=api.github.com github.com`); every process then
// sees only `effect-ci-secret-GITHUB_TOKEN`, and the host's outbound HTTPS proxy puts the real
// value in place of that placeholder on requests to those hosts, and no others. Sent anywhere
// else, the placeholder is useless. A secret with no hosts listed stays a raw environment
// variable, as on a GitHub runner: the operator's explicit opt-in. One whose list can't be
// read goes to no step (`unreadableHosts`), and `ci setup` refuses such a list.

const hostsPrefix = "EFFECT_CI_SECRET_HOSTS_";
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** The host's own deploy proxy answers these (deployment-proxy.ts): no workflow secret can claim them. */
const reservedHosts = new Set(["api.cloudflare.com", "registry.cloudflare.com"]);

export const secretPlaceholder = (name: string) => `effect-ci-secret-${name}`;

const listed = (value: string) => [...new Set(value.toLowerCase().split(/[\s,]+/).filter(Boolean))];
const usable = (host: string) => hostname.test(host) && !reservedHosts.has(host);
/** Every `EFFECT_CI_SECRET_HOSTS_NAME` the operator set, with the hosts in it that can be read. */
const hostLists = (environment: object): ReadonlyArray<readonly [name: string, hosts: ReadonlyArray<string>]> =>
  Object.entries(environment).flatMap(([key, value]) => key.startsWith(hostsPrefix) && typeof value === "string"
    ? [[key.slice(hostsPrefix.length), listed(value).filter(usable)] as const] : []);

/** `{ NAME: [host, …] }` for every `EFFECT_CI_SECRET_HOSTS_NAME` with a host that can be read. */
export const secretHosts = (environment: object): Record<string, ReadonlyArray<string>> =>
  Object.fromEntries(hostLists(environment).filter(([, hosts]) => hosts.length));

/** The secrets whose list of hosts names none that can be read (`https://api.example.com`). No step gets one: raw is only
 * for a secret nobody listed hosts for. Not the Cloudflare token: the deploy proxy keeps that one out whatever its list says. */
export const unreadableHosts = (environment: object): ReadonlyArray<string> =>
  hostLists(environment).filter(([name, hosts]) => !hosts.length && name !== "CLOUDFLARE_API_TOKEN").map(([name]) => name);

/** `ci setup` stops here, before it changes anything, when a list of hosts holds anything but host names. It never prints
 * what it found: that may hold a password, or be the secret itself. */
export const refuseUnreadableHosts = (environment: object): void => {
  for (const [key, value] of Object.entries(environment)) {
    if (!key.startsWith(hostsPrefix) || typeof value !== "string") continue;
    const hosts = listed(value), wrong = hosts.find(host => !usable(host));
    if (hosts.length && wrong === undefined) continue;
    const why = wrong === undefined ? "it is empty" : reservedHosts.has(wrong) ? `${wrong} is only for the host's own deploys, whose token a step gets with CI.env("CLOUDFLARE_API_TOKEN")` : "it holds something that isn't a plain host name";
    throw Error(`${key} can't be used, so nothing was changed: ${why}. Write only host names, with a space between two:\n  ${key}="api.example.com"`);
  }
};

export interface WithheldSecret {
  readonly name: string;
  readonly value: string;
  readonly hosts: ReadonlyArray<string>;
}

/** One command's withheld secrets, added to its HTTPS requests to each secret's own hosts. */
export class SecretProxy {
  private readonly secrets: ReadonlyArray<WithheldSecret>;
  private readonly upstream: (request: Request) => Promise<Response>;
  constructor(secrets: ReadonlyArray<WithheldSecret>,
    // Workers' fetch needs its global receiver: keep the default call in the global scope.
    upstream: (request: Request) => Promise<Response> = request => fetch(request)) {
    this.secrets = secrets; this.upstream = upstream;
  }

  fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const secrets = url.protocol === "https:" && !url.port ? this.secrets.filter(secret => secret.hosts.includes(url.hostname)) : [];
    if (!secrets.length) return this.upstream(new Request(request, { redirect: "manual" }));
    const fill = (text: string) => secrets.reduce((result, secret) => result.replaceAll(secretPlaceholder(secret.name), secret.value), text);
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      const basic = name === "authorization" && /^basic /i.exec(value);
      // git sends `https://user:<placeholder>@host` as Basic credentials.
      headers.set(name, basic ? `Basic ${btoa(fill(atob(value.slice(basic[0].length).trim())))}` : fill(value));
    }
    // Never follow a redirect with a secret: the client follows it, through this proxy again.
    return this.upstream(new Request(fill(url.href), { method: request.method, headers, redirect: "manual",
      ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body, duplex: "half" } as RequestInit) }));
  }
}
