// Workflow secrets that never enter the container. The operator lists the hosts a secret is
// for (`EFFECT_CI_SECRET_HOSTS_GITHUB_TOKEN=api.github.com github.com`); every process then
// sees only `effect-ci-secret-GITHUB_TOKEN`, and the host's outbound HTTPS proxy puts the real
// value in place of that placeholder on requests to those hosts, and no others. Sent anywhere
// else, the placeholder is useless. A secret with no hosts listed stays a raw environment
// variable, as on a GitHub runner: the operator's explicit opt-in.

const hostsPrefix = "EFFECT_CI_SECRET_HOSTS_";
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** The host's own deploy proxy answers these (deployment-proxy.ts): no workflow secret can claim them. */
const reservedHosts = new Set(["api.cloudflare.com", "registry.cloudflare.com"]);

export const secretPlaceholder = (name: string) => `effect-ci-secret-${name}`;

/** `{ NAME: [host, …] }` for every `EFFECT_CI_SECRET_HOSTS_NAME` the operator set. */
export const secretHosts = (environment: object): Record<string, ReadonlyArray<string>> =>
  Object.fromEntries(Object.entries(environment).flatMap(([key, value]) => {
    const name = key.slice(hostsPrefix.length);
    if (!key.startsWith(hostsPrefix) || !/^[A-Z_][A-Z0-9_]*$/.test(name) || typeof value !== "string") return [];
    const hosts = [...new Set(value.toLowerCase().split(/[\s,]+/).filter(host => hostname.test(host) && !reservedHosts.has(host)))];
    return hosts.length ? [[name, hosts]] : [];
  }));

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
