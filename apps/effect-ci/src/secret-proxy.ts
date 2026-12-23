// Workflow secrets that never enter the container. The operator lists the hosts a secret is
// for (`EFFECT_CI_SECRET_HOSTS_GITHUB_TOKEN=api.github.com github.com`); every process then
// sees only `effect-ci-secret-GITHUB_TOKEN-end`, and the host's outbound HTTPS proxy puts the real
// value in place of that placeholder on requests to those hosts, and no others: in every header
// and in the address, never in the body. Sent anywhere else, the placeholder is useless. A secret with no hosts listed stays a raw environment
// variable, as on a GitHub runner: the operator's explicit opt-in. One whose list can't be
// read goes to no step (`unreadableHosts`), and `ci setup` refuses such a list.

const hostsPrefix = "EFFECT_CI_SECRET_HOSTS_";
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** The host's own deploy proxy answers these (deployment-proxy.ts): no workflow secret can claim them. */
const reservedHosts = new Set(["api.cloudflare.com", "registry.cloudflare.com"]);

/** A name holds no `-`, so one placeholder is never part of another (API and API_KEY). */
export const secretPlaceholder = (name: string) => `effect-ci-secret-${name}-end`;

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

/** How the operator lets a secret go to one more host. */
const allow = ({ name, hosts }: WithheldSecret) => `To let it go to another host too: EFFECT_CI_SECRET_HOSTS_${name}="${hosts.join(" ")} other.example.com" ci setup`;

/** `value` as it can stand in an address. One copied from an address (`abc%3D`) stays as it is. */
const inPath = (value: string) => /^(?:[\w.~!$'()*,;:@&=+/-]|%[0-9A-Fa-f]{2})*$/.test(value) ? value : encodeURI(value).replace(/[?#]/g, encodeURIComponent);
const inQuery = (value: string) => /^(?:[\w.~!$'()*,;:@/?-]|%[0-9A-Fa-f]{2})*$/.test(value) ? value : encodeURIComponent(value);

/** `value` and the other ways an address or an answer may write it, longest first. */
export const writtenForms = (value: string): ReadonlyArray<string> => {
  const encoded = [inPath(value), inQuery(value), encodeURIComponent(value)];
  return [...new Set([value, ...encoded, ...encoded.map(text => text.replace(/%[0-9A-F]{2}/g, code => code.toLowerCase()))])].sort((a, b) => b.length - a.length);
};

const basicText = (credentials: string): string | undefined => {
  try { return new TextDecoder().decode(Uint8Array.from(atob(credentials.trim()), char => char.charCodeAt(0))); } catch { return undefined; }
};
const basic = (text: string) => `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}`;

/** One command's withheld secrets, added to its HTTPS requests to each secret's own hosts. */
export class SecretProxy {
  private readonly secrets: ReadonlyArray<WithheldSecret>;
  private readonly upstream: (request: Request) => Promise<Response>;
  /** The secrets a request took to one of their hosts. */
  private readonly sent = new Set<string>();
  /** What the command's output says about a placeholder that stayed one. */
  private readonly stayed = new Map<string, string>();
  constructor(secrets: ReadonlyArray<WithheldSecret>,
    // Workers' fetch needs its global receiver: keep the default call in the global scope.
    upstream: (request: Request) => Promise<Response> = request => fetch(request)) {
    this.secrets = secrets; this.upstream = upstream;
  }

  /** Lines for the command's output: each secret whose placeholder stayed one, and what to do. Never a value. */
  notes(failed: boolean): ReadonlyArray<string> {
    const unused = failed ? this.secrets.filter(({ name }) => !this.sent.has(name) && ![...this.stayed.keys()].some(key => key.startsWith(`${name} `))) : [];
    return [...this.stayed.values(), ...unused.map(secret => `${secret.name} is a placeholder in this step, and no request took it to ${secret.hosts.join(" or ")} over HTTPS. ${allow(secret)}`)];
  }

  /** `body`, unchanged. A placeholder in it stays one: a service may keep a body and show it to anyone. */
  private watched(body: ReadableStream<Uint8Array>, length: string | null, host: string): ReadableStream<Uint8Array> {
    const decoder = new TextDecoder("latin1"), looks = this.secrets.map(secret => ({ secret, placeholder: secretPlaceholder(secret.name) }));
    const keep = Math.max(...looks.map(({ placeholder }) => placeholder.length)) - 1;
    let tail = "";
    const seen = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform: (chunk, controller) => {
      const text = tail + decoder.decode(chunk, { stream: true });
      for (const { secret: { name }, placeholder } of looks) if (text.includes(placeholder))
        this.stayed.set(`${name} body ${host}`, `${name} was in the body of a request to ${host}, where it stays a placeholder. The host puts the real value only in headers and in the address.`);
      tail = text.slice(-keep);
      controller.enqueue(chunk);
    } }));
    // Some services refuse an upload that doesn't say how long it is.
    return length !== null && typeof FixedLengthStream === "function" ? seen.pipeThrough(new FixedLengthStream(Number(length))) : seen;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!this.secrets.length) return this.upstream(new Request(request, { redirect: "manual" }));
    const allowed = (secret: WithheldSecret) => url.protocol === "https:" && !url.port && secret.hosts.includes(url.hostname);
    const fill = (text: string, write: (value: string) => string = value => value) => this.secrets.reduce((result, secret) => {
      const placeholder = secretPlaceholder(secret.name);
      if (!result.includes(placeholder)) return result;
      if (!allowed(secret)) {
        this.stayed.set(`${secret.name} host ${url.host}`, `${secret.name} went to ${url.host} as a placeholder: it may only go to ${secret.hosts.join(" or ")}. ${allow(secret)}`);
        return result;
      }
      this.sent.add(secret.name);
      return result.replaceAll(placeholder, () => write(secret.value));
    }, text);
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      // git sends `https://user:<placeholder>@host` as Basic credentials.
      const [, credentials] = /authorization$/.test(name) && /^basic (.*)$/i.exec(value) || [];
      const text = credentials === undefined ? undefined : basicText(credentials), filled = text === undefined ? undefined : fill(text);
      headers.set(name, filled !== text ? basic(filled!) : fill(value));
    }
    url.pathname = fill(url.pathname, inPath);
    url.search = fill(url.search, inQuery);
    // Never follow a redirect with a secret: the client follows it, through this proxy again.
    const response = await this.upstream(new Request(url, { method: request.method, headers, redirect: "manual",
      ...(request.method === "GET" || request.method === "HEAD" || !request.body ? {}
        : { body: this.watched(request.body, request.headers.get("content-length"), url.host), duplex: "half" } as RequestInit) }));
    // A service that answers with the address it was asked, such as a redirect to another host: the client would send the value on.
    const withdraw = (text: string) => this.secrets.filter(({ value }) => value.length >= 4).reduce((result, secret) => writtenForms(secret.value).reduce((out, form) => out.replaceAll(form, secretPlaceholder(secret.name)), result), text);
    const told = [...response.headers].filter(([name, value]) => name !== "set-cookie" && withdraw(value) !== value);
    if (!told.length) return response;
    const answer = new Response(response.body, response);
    for (const [name, value] of told) answer.headers.set(name, withdraw(value));
    return answer;
  }
}
