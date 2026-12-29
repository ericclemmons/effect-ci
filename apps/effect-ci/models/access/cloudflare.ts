// Who may sign in to a host: a real plan and apply of its Access application, against a fake Cloudflare.
import * as Alchemist from "alchemy/Alchemist";
import * as Alchemy from "alchemy";
import { SuppressMissingProviderConfig } from "alchemy/Auth/Profile";
import { inMemoryState } from "alchemy/State/InMemoryState";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Providers from "@effect-ci/alchemy-cloudflare";
import { hostAccess, HostAccessProvider } from "../../host-access.ts";
import { liveHost } from "../../live-settings.ts";
import { runInfrastructure } from "../../../../packages/cli/src/infrastructure.ts";
import { confirmOperators, keepOperators, prepareLogins, wantedPeople } from "../../sign-in.ts";

export const account = "0".repeat(32); const login = { token: "fixture-only", accountId: account };
/** Who runs the setup. */
export const you = "ada@example.invalid";
export const membersLogin = { id: "members", type: "cloudflare", config: { restrict_to_account_members: true } }, pin = { id: "pin", type: "onetimepin", config: {} };

/** `worker`: the host is deployed. */
export const cloudflare = (t: { after: (clean: () => void) => void }, worker = true) => {
  const before = { ...process.env }, realFetch = globalThis.fetch;
  t.after(() => { process.env = before; globalThis.fetch = realFetch; });
  Object.assign(process.env, { CLOUDFLARE_API_TOKEN: login.token, CLOUDFLARE_ACCOUNT_ID: account, CI: "true" });
  const fake = { app: undefined as any, worker, writes: 0, ignoresWrites: false, workflows: [] as object[], organization: true, mayAddLogins: true, added: [] as object[],
    logins: [{ id: "pin", type: "onetimepin", config: {} }] as object[] | undefined, members: [] as object[] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init), path = new URL(request.url).pathname.replace(`/client/v4/accounts/${account}`, "");
    const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result, result_info: { page: 1, per_page: 1000, count: 1, total_count: 1, total_pages: 1 } });
    if (request.method === "DELETE") { if (!fake.ignoresWrites) fake.app = undefined; return ok({}); }
    if (request.method === "POST" && path === "/access/identity_providers") {
      if (!fake.mayAddLogins) return Response.json({ success: false, errors: [], messages: [] }, { status: 403 });
      const body = await request.json() as any;
      fake.added.push(body); fake.logins!.push({ id: `added-${body.type}`, ...body });
      return ok(fake.logins!.at(-1));
    }
    if (request.method !== "GET") {
      const body = await request.json() as any;
      fake.writes++;
      if (!fake.ignoresWrites) fake.app = { ...fake.app, ...body, id: "11111111-1111-1111-1111-111111111111", aud: "audience", policies: body.policies.map((policy: any, index: number) => ({ id: `policy-${index}`, reusable: false, precedence: index + 1, ...policy })) };
      return ok(fake.app);
    }
    if (path === "/access/organizations" && fake.organization) return ok({ auth_domain: "fixture.cloudflareaccess.com" });
    if (path === "/access/apps") return ok(fake.app ? [fake.app] : []);
    if (path === "/access/identity_providers" && fake.logins) return ok(fake.logins);
    if (path === "/members") { const at = (Number(new URL(request.url).searchParams.get("page")) - 1) * 50; return ok(fake.members.slice(at, at + 50)); }
    if (path === "/access/service_tokens") return ok([{ id: "agents-token", name: "effect-ci-agents" }]);
    if (path.startsWith("/access/apps/") && fake.app) return ok(fake.app);
    if (path === "/workflows/effect-ci/versions") return ok(fake.workflows);
    if (path === "/workers/scripts/effect-ci/settings" && fake.worker) return ok({ bindings: Object.entries({ EFFECT_CI_HOST_NAME: "effect-ci", EFFECT_CI_ACCESS_AUD: "audience" }).map(([name, text]) => ({ name, type: "plain_text", text })) });
    return Response.json({ success: false, errors: [{ code: 11021, message: "not found" }] }, { status: 404 });
  }) as typeof fetch;

  const state = {}, said: string[] = [], asked: string[] = [];
  /** `during`: what someone does on Cloudflare between its plan and its writes. `answer`: a person is there to ask. */
  type Options = { readonly during?: () => void; readonly plan?: boolean; readonly answer?: boolean };
  /** `ci setup` with these flags. */
  const ci = async (flags: ReadonlyArray<string>, options: Options = {}) => {
    for (const key of ["OPERATORS_CHOSEN", "OPERATOR_EMAILS", "MEMBERS"]) delete process.env[`EFFECT_CI_${key}`];
    let done!: Awaited<ReturnType<typeof deploy>>;
    await runInfrastructure([...flags, ...(options.plan ? ["--plan"] : [])], { source: {} as never, format: "text" }, { log: () => {}, interactive: options.answer !== undefined, repository: () => undefined,
      host: () => ({ name: "effect-ci", asked: false, origin: undefined, own: "effect-ci", ids: [], repository: undefined }), deploy: async () => { done = await deploy(options); return { plan: [] }; } } as never);
    return done;
  };
  const setup = (named?: ReadonlyArray<string>, { members, ...options }: Options & { readonly members?: boolean } = {}) =>
    ci([...(named ?? []).flatMap(email => ["--email", email]), ...(members === undefined ? [] : [members ? "--members" : "--no-members"])], options);
  /** What setup, or the host's deploy of itself, does with this process's variables. */
  const deploy = async (options: Options = {}) => {
    const ask = options.answer === undefined ? undefined : async (question: string) => { asked.push(question); return options.answer!; };
    asked.length = 0;
    said.length = 0; fake.writes = 0;
    const log = console.error;
    console.error = (line: string) => { said.push(line); };
    try {
      const { access, broken } = await liveHost(login, "effect-ci", { EFFECT_CI_MAX_RUNS: "20" });
      if (broken) throw broken;
      keepOperators(process.env, "effect-ci", access, you);
      const later = await prepareLogins(login, "effect-ci", process.env, access, { ask, plan: options.plan ?? false });
      const stack = Alchemy.Stack("HostAccess", { providers: Layer.mergeAll(Providers.providers, HostAccessProvider.pipe(Layer.provide(Providers.providers))) as any, state: inMemoryState(state) as any }, Effect.gen(function* () {
        yield* hostAccess({ name: "effect-ci", people: wantedPeople(process.env), accountId: account, agents: "agents-token" });
      }) as any);
      const actions = await Effect.runPromise(Effect.gen(function* () {
        const plan = yield* Alchemist.plan({ stack: stack as any, stage: "test", operation: "deploy" });
        options.during?.();
        if (!options.plan) yield* Effect.asVoid(Alchemist.apply(plan));
        return plan.resources.map(resource => resource.action);
      }).pipe(Effect.provide(Alchemist.layer()), Effect.provideService(SuppressMissingProviderConfig, true), Effect.scoped) as Effect.Effect<string[], unknown>);
      if (!options.plan) fake.worker = true;
      await confirmOperators(login, "effect-ci", process.env, access, { ...(options.plan ? { plan: true } : {}), wait: 1, ask: later && !options.plan ? ask : undefined });
      return { actions, writes: fake.writes, said: [...said], asked: [...asked] };
    } finally { console.error = log; }
  };
  /** The Access part of `ci teardown`. */
  const teardown = () => Effect.runPromise(Effect.gen(function* () {
    const stack = Alchemy.Stack("HostAccess", { providers: Layer.mergeAll(Providers.providers, HostAccessProvider.pipe(Layer.provide(Providers.providers))) as any, state: inMemoryState(state) as any }, Effect.void as any);
    const plan = yield* Alchemist.plan({ stack: stack as any, stage: "test", operation: "destroy" });
    yield* Alchemist.apply(plan);
    return plan.resources.map(resource => resource.action);
  }).pipe(Effect.provide(Alchemist.layer()), Effect.provideService(SuppressMissingProviderConfig, true), Effect.scoped) as Effect.Effect<string[], unknown>);
  const people = () => fake.app.policies[0].include.map((each: any) => each.email?.email ?? (each.cloudflare_account_member?.account_id === account ? "members" : JSON.stringify(each)));
  const dashboard = (change: (policy: any, app: any) => void) => { fake.app = structuredClone(fake.app); change(fake.app.policies[0], fake.app); };
  return { fake, ci, setup, deploy, teardown, people, dashboard };
};
