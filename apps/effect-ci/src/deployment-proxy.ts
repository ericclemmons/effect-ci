import { AppMarker, workerWritten } from "./deployed-apps.ts";
import { sendUpload, type Refusal } from "./refused-upload.ts";

/** Non-secret CLI credentials. Real credentials exist only in the host proxy. In parts: a host that deploys a host uploads this code,
 * and refuses an upload with the whole word in it (refused-upload.ts). */
export const deploymentToken = ["effect-ci", "outbound", "proxy"].join("-");

/** One command's outbound authentication, discarded when that command exits. */
export class DeploymentProxy {
  private registry: { username: string; password: string } | undefined;
  private registryBearer: string | undefined;
  private readonly expires = Date.now() + 30 * 60_000;
  private readonly account: string;
  private readonly token: string;
  private readonly upstream: (request: Request) => Promise<Response>;
  /** Marks the Workers this host's command makes (deployed-apps.ts); none without the host's name. */
  private readonly apps: AppMarker | undefined;
  private readonly refusal: Refusal | undefined;
  private readonly time: <A>(name: string, work: () => Promise<A>) => Promise<A>;
  constructor(account: string, token: string,
    // Workers' global fetch requires its global receiver. Storing fetch itself
    // and invoking this.upstream(request) binds it to this proxy (Node permits
    // that, Workerd throws). Keep the default call in the global scope.
    upstream: (request: Request) => Promise<Response> = request => fetch(request),
    /** A registry login the host already holds (an image build's push), used for the dummy one Docker sends. */
    registry?: { readonly username: string; readonly password: string },
    /** The host whose live sites to mark, and its `--profile` timer: marking is Cloudflare API calls of its own. */
    apps?: { readonly host?: string | undefined; readonly time?: <A>(name: string, work: () => Promise<A>) => Promise<A> },
    refusal?: Refusal) {
    this.refusal = refusal;
    this.account = account; this.token = token; this.upstream = upstream;
    if (registry) this.registry = { ...registry };
    const host = apps?.host;
    this.time = apps?.time ?? (async (_name, work) => work());
    this.apps = host && token ? new AppMarker(host, (path, init = {}) => this.upstream(new Request(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`,
      { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${token}` } }))) : undefined;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const deny = () => new Response("Deployment proxy request denied", { status: 403 });
    if (Date.now() >= this.expires || url.protocol !== "https:" || url.port) return deny();
    const api = url.hostname === "api.cloudflare.com";
    const registry = url.hostname === "registry.cloudflare.com";
    if (!api && !registry) return deny();
    if (api && !url.pathname.startsWith(`/client/v4/accounts/${this.account}/`)
      && url.pathname !== "/client/v4/user/tokens/verify") return deny();
    if (registry && !this.registry) return deny();
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    const dummy = headers.get("authorization") === `Bearer ${deploymentToken}`;
    if (registry) headers.set("authorization", dummy && this.registryBearer ? `Bearer ${this.registryBearer}`
      : `Basic ${btoa(`${this.registry!.username}:${this.registry!.password}`)}`);
    // Any other key is the command's own, such as the one Cloudflare gives cf to upload a Worker's page files.
    else if (dummy) headers.set("authorization", `Bearer ${this.token}`);
    try {
      let preparationBody: string | undefined;
      if (api && request.method === "POST" && !url.search && url.pathname === `/client/v4/accounts/${this.account}/containers/image-preparations`) {
        const body = await request.clone().text();
        try {
          const value = body.length <= 4096 ? JSON.parse(body) : undefined;
          const prefix = `registry.cloudflare.com/${this.account}/`;
          if (value && Object.keys(value).length === 1 && typeof value.image === "string"
            && value.image.startsWith(prefix)
            && /^[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/.test(value.image.slice(prefix.length))) preparationBody = body;
        } catch { /* Unknown requests keep their original one-shot behavior. */ }
      }
      // Only a write made with the host's own credentials can make a Worker the host made.
      const app = api && dummy && this.apps ? workerWritten(this.account, request.method, url,
        request.method === "POST" && url.pathname.endsWith("/workers/workers") ? await request.clone().text() : undefined) : undefined;
      if (app) await this.time("deploy proxy: is the live site the host's", () => this.apps!.seen(app.name));
      const outbound = new Request(request, { headers, redirect: "manual",
        ...(preparationBody === undefined ? {} : { body: preparationBody }) });
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        response = preparationBody === undefined ? await sendUpload(outbound, this.refusal, this.upstream) : await this.upstream(new Request(outbound, { body: preparationBody }));
        // Cloudflare explicitly defines preparation as idempotent for this
        // digest-pinned image: https://developers.cloudflare.com/api/resources/containers/subresources/images/methods/prepare/
        // Never extend this policy to uploads, deployments, registry pushes,
        // transport exceptions, or arbitrary POSTs. Pin the exact body above.
        const delay = [250, 750, 1500][attempt];
        if (preparationBody === undefined || delay === undefined || ![500, 502, 503, 504].includes(response.status)) break;
        await response.body?.cancel();
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      // cf's Docker login also stays outside the VM: Docker receives dummy
      // credentials and this same outbound proxy authenticates registry traffic.
      if (api && url.pathname === `/client/v4/accounts/${this.account}/containers/registries/registry.cloudflare.com/credentials`
        && response.ok) {
        const body = await response.json() as { result?: { username?: string; password?: string } };
        const credentials = body.result;
        if (!credentials?.username || !credentials.password) return new Response("Invalid registry credentials response", { status: 502 });
        this.registry = { username: credentials.username, password: credentials.password };
        return Response.json({ ...body, result: { ...credentials, username: deploymentToken, password: deploymentToken } });
      }
      if (registry && response.ok && response.headers.get("content-type")?.includes("application/json")) {
        const body = await response.clone().json() as Record<string, unknown>;
        // Some registries exchange Basic login for a bearer token. Keep that
        // exchange host-only as well; Docker continues with an opaque marker.
        if (typeof body.token === "string" || typeof body.access_token === "string") {
          this.registryBearer = (body.token ?? body.access_token) as string;
          return Response.json({ ...body,
            ...(body.token ? { token: deploymentToken } : {}),
            ...(body.access_token ? { access_token: deploymentToken } : {}) });
        }
      }
      if (app?.deploys && response.ok) await this.time("deploy proxy: mark the live site", () => this.apps!.mark(app.name));
      // Never follow an authenticated redirect in the host. Docker can follow
      // registry upload locations itself; that request is intercepted again.
      return response;
    } catch {
      return new Response("Deployment upstream request failed", { status: 502 });
    }
  }
}
