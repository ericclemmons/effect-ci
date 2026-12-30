// Short-lived Cloudflare deploy credentials for the standalone host.
//
// `effect-ci setup` creates these from the operator's `cf` login:
// - `CLOUDFLARE_TOKEN_ISSUER`: a user API token that may create API tokens. A run
//   on an allowed ref (default: the repository's default branch), for a commit the host itself landed
//   there after its MergeQueue run passed, then gets a fresh 30-minute
//   token scoped to Workers Scripts Write on the account. The run revokes every
//   token it minted when it ends; expiry covers an interrupted run.
// - Fallback, `CLOUDFLARE_DEPLOY_TOKEN`: a long-lived token scoped to Workers
//   Scripts Write, passed as-is to runs on allowed refs (rotated by each deploy).
// The credential reaches only the project workflow's command, as
// `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, so `cf deploy` works
// unchanged. Other refs, and hosts without either secret, never receive one.

export interface DeployCredentialsEnvironment {
  readonly CLOUDFLARE_TOKEN_ISSUER?: string;
  readonly CLOUDFLARE_DEPLOY_TOKEN?: string;
  /** An account token with only Workers Containers Write, which a plain setup creates instead of the issuer. */
  readonly CLOUDFLARE_CONTAINERS_TOKEN?: string;
  readonly EFFECT_CI_DEPLOY_ACCOUNT_ID?: string;
  /** Space-separated refs that may deploy, of those the host lands on. Default: each repository's default branch. */
  readonly EFFECT_CI_DEPLOY_REFS?: string;
  /** Comma-separated permission group names. Default `Workers Scripts Write`. */
  readonly EFFECT_CI_DEPLOY_PERMISSIONS?: string;
}

type Fetch = typeof fetch;
const api = "https://api.cloudflare.com/client/v4";
const ttlMinutes = 30;

const accountKnown = (environment: DeployCredentialsEnvironment) => /^[a-f0-9]{32}$/.test(environment.EFFECT_CI_DEPLOY_ACCOUNT_ID ?? "");
/** Per-run tokens: there is something to revoke when a run ends. */
export const deployCredentialsEnabled = (environment: DeployCredentialsEnvironment): boolean =>
  !!environment.CLOUDFLARE_TOKEN_ISSUER && accountKnown(environment);

/** The Containers API (image builds, snapshots) is reachable: with the account's Containers
 * token, or per-run tokens from the issuer. */
export const containersApiEnabled = (environment: DeployCredentialsEnvironment): boolean =>
  accountKnown(environment) && (!!environment.CLOUDFLARE_CONTAINERS_TOKEN || !!environment.CLOUDFLARE_TOKEN_ISSUER);

/** Writes down that a run is about to mint a token. A run with nothing written down has none to revoke, so
 * nothing is minted unless this succeeds. */
export type Minting = (instanceId: string) => Promise<unknown>;

/** A Containers token: the account's, or one the issuer mints for this run (revoked when it ends). */
export const containersToken = (environment: DeployCredentialsEnvironment, instanceId: string, minting: Minting, fetcher: Fetch = fetch): Promise<string> =>
  environment.CLOUDFLARE_CONTAINERS_TOKEN ? Promise.resolve(environment.CLOUDFLARE_CONTAINERS_TOKEN)
    : mintRunToken(environment, instanceId, ["Workers Containers Write"], minting, fetcher);

/** Whether a commit landed on `ref`, always a default branch, may deploy. */
const deploysFrom = (environment: DeployCredentialsEnvironment, ref: string): boolean => {
  const refs = (environment.EFFECT_CI_DEPLOY_REFS ?? "").split(/\s+/).filter(Boolean);
  return !refs.length || refs.includes(ref);
};

/** Stable per run, so revocation finds every token a retried step minted. */
export const runTokenName = (instanceId: string) => `effect-ci run ${instanceId}`.slice(0, 120);

const request = async <T>(fetcher: Fetch, issuer: string, path: string, init: RequestInit = {}): Promise<T> => {
  const response = await fetcher(`${api}${path}`, {
    ...init, redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${issuer}`, "content-type": "application/json" },
  });
  // Never propagate response bodies: token creation responses hold credentials.
  if (!response.ok) throw Error(`Cloudflare token API ${init.method ?? "GET"} ${path.split("?")[0]!.replace(/[a-f0-9]{32}/g, "…")} failed (${response.status})`);
  const body = await response.json() as { success?: boolean; result?: T };
  if (body.success !== true) throw Error("Cloudflare token API request failed");
  return body.result as T;
};

const permissionGroups = async (fetcher: Fetch, environment: DeployCredentialsEnvironment, names: ReadonlyArray<string>) => {
  return Promise.all(names.map(async name => {
    const groups = await request<ReadonlyArray<{ id: string; name: string }>>(fetcher, environment.CLOUDFLARE_TOKEN_ISSUER!,
      `/user/tokens/permission_groups?name=${encodeURIComponent(name)}`);
    const group = groups.find(entry => entry.name === name);
    if (!group) throw Error(`Permission group ${name} not found`);
    return { id: group.id };
  }));
};

export type RunEventSource = { readonly ref?: string; readonly schedule?: { readonly cron: string; readonly scheduledTime: number };
  readonly queue?: { readonly base: string }; readonly event?: { readonly type: string; readonly payload: unknown } };

/** The event a run's project sees (EFFECT_CI_EVENT and GITHUB_REF below): a merge-queue
 * candidate is GitHub's merge_group, a repository schedule a schedule, a branch a push, and an
 * event from the events endpoint its own name, with no ref. */
export const runEventName = (run: RunEventSource): { readonly name: string; readonly ref?: string } | undefined =>
  run.event ? { name: run.event.type }
  : run.queue ? (run.ref ? { name: "merge_group", ref: run.ref } : undefined)
  : !run.ref?.startsWith("refs/heads/") ? undefined
  : { name: run.schedule ? "schedule" : "push", ref: run.ref };

/** Whether a run gets the deploy token: a commit the host landed, on a deploy ref, or an event's handler on it. */
export const deployTokenFor = (environment: DeployCredentialsEnvironment, run: { readonly landed: boolean; readonly ref?: string; readonly event?: unknown; readonly queue?: unknown }): boolean =>
  run.landed && !run.queue && accountKnown(environment) && (!!run.event || !!run.ref && deploysFrom(environment, run.ref));

/** Whether this host has a deploy token to give, to any run. */
export const deployTokenKnown = (environment: DeployCredentialsEnvironment): boolean =>
  accountKnown(environment) && !!(environment.CLOUDFLARE_TOKEN_ISSUER || environment.CLOUDFLARE_DEPLOY_TOKEN);

/** The project command's environment: the push event, and on an allowed ref with
 * an issuer, a fresh deploy token. Called by the trusted Workflow only. */
export const runEnvironment = async (
  environment: DeployCredentialsEnvironment,
  run: { readonly instanceId: string; readonly ref?: string; readonly schedule?: { readonly cron: string; readonly scheduledTime: number };
    readonly queue?: { readonly base: string }; readonly revision?: string;
    readonly event?: { readonly type: string; readonly payload: unknown };
    /** The host landed this commit on this ref, its default branch: after its MergeQueue run passed, or at once without a queue
     * (artifacts-push.ts landedRun). Nothing else deploys: not a raw push, not `POST /runs`. */
    readonly landed?: boolean },
  minting: Minting,
  fetcher: Fetch = fetch,
): Promise<Record<string, string>> => {
  // A commit waiting in a merge queue has not landed: a MergeQueue event (GitHub's
  // merge_group) on its queue ref, and never a deploy token, whatever its base.
  // An event that is not a push (a flag, an alert, a webhook): its name and payload, and no ref. It runs
  // the landed default-branch head's code, so a handler whose step declares CLOUDFLARE_API_TOKEN deploys
  // (`landed` here means that head is still one the host landed); nothing else gets a token.
  if (run.event) {
    const event = { EFFECT_CI_EVENT: run.event.type, EFFECT_CI_EVENT_PAYLOAD: JSON.stringify(run.event.payload ?? {}) };
    return deployTokenFor(environment, { ...run, landed: run.landed === true }) ? { ...event, ...await deployToken(environment, run.instanceId, minting, fetcher) } : event;
  }
  if (run.queue) return {
    EFFECT_CI_EVENT: "merge_group", ...(run.ref ? { GITHUB_REF: run.ref } : {}),
    EFFECT_CI_EVENT_PAYLOAD: JSON.stringify({ merge_group: { base_ref: `refs/heads/${run.queue.base}`,
      ...(run.ref ? { head_ref: run.ref } : {}), ...(run.revision ? { head_sha: run.revision } : {}) } }),
  };
  // `effect-ci push` and Artifacts push events are pushes to a branch, and a
  // repository's `export const schedule` firing is a Schedule. ci.ts reads them
  // as `CI.WorkflowEvent` (`CI.Condition.event("Push")`, `.ref(...)`).
  const named = runEventName(run);
  const event: Record<string, string> = !named ? {}
    : { EFFECT_CI_EVENT: named.name, ...(named.ref ? { GITHUB_REF: named.ref } : {}), ...(run.schedule ? { EFFECT_CI_EVENT_PAYLOAD: JSON.stringify(run.schedule) } : {}) };
  if (!deployTokenFor(environment, { ...run, landed: run.landed === true })) return event;
  return { ...event, ...await deployToken(environment, run.instanceId, minting, fetcher) };
};

/** The run's deploy token and account: the operator's fixed token, or a fresh one from the issuer. */
const deployToken = async (environment: DeployCredentialsEnvironment, instanceId: string, minting: Minting, fetcher: Fetch): Promise<Record<string, string>> => {
  const accountId = environment.EFFECT_CI_DEPLOY_ACCOUNT_ID!;
  if (!environment.CLOUDFLARE_TOKEN_ISSUER)
    return environment.CLOUDFLARE_DEPLOY_TOKEN ? { CLOUDFLARE_API_TOKEN: environment.CLOUDFLARE_DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: accountId } : {};
  const token = await mintRunToken(environment, instanceId,
    (environment.EFFECT_CI_DEPLOY_PERMISSIONS || "Workers Scripts Write").split(",").map(name => name.trim()).filter(Boolean), minting, fetcher);
  console.info("[deploy-credentials] issued", { run: instanceId, ttlMinutes });
  return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId };
};

/** A fresh 30-minute account token named after the run, so the run's
 * `revoke deploy credentials` step deletes it with the rest. Host code only:
 * the value never belongs in a Workflow step result. */
export const mintRunToken = async (
  environment: DeployCredentialsEnvironment, instanceId: string, permissions: ReadonlyArray<string>, minting: Minting, fetcher: Fetch = fetch,
): Promise<string> => {
  if (!deployCredentialsEnabled(environment)) throw Error("Deploy credentials are not configured on this host");
  await minting(instanceId);
  const token = await request<{ id?: string; value?: string }>(fetcher, environment.CLOUDFLARE_TOKEN_ISSUER!, `/user/tokens`, {
    method: "POST",
    body: JSON.stringify({
      name: runTokenName(instanceId),
      // The token API rejects fractional seconds.
      expires_on: new Date(Date.now() + ttlMinutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      policies: [{
        effect: "allow",
        permission_groups: await permissionGroups(fetcher, environment, permissions),
        resources: { [`com.cloudflare.api.account.${environment.EFFECT_CI_DEPLOY_ACCOUNT_ID}`]: "*" },
      }],
    }),
  });
  if (!token.id || !token.value || /[\r\n]/.test(token.value)) throw Error("Invalid token response");
  console.info("[deploy-credentials] minted", { run: instanceId, token: token.id, permissions });
  return token.value;
};

/** Delete every token minted for this run. Returns how many were revoked. */
export const revokeRunCredentials = async (
  environment: DeployCredentialsEnvironment,
  instanceId: string,
  fetcher: Fetch = fetch,
): Promise<number> => {
  if (!deployCredentialsEnabled(environment)) return 0;
  const name = runTokenName(instanceId);
  // Find first, then delete: deleting while paging would shift the pages.
  const matches: Array<string> = [];
  for (let page = 1; page <= 20; page++) {
    const tokens = await request<ReadonlyArray<{ id: string; name: string }>>(fetcher, environment.CLOUDFLARE_TOKEN_ISSUER!,
      `/user/tokens?per_page=50&page=${page}`);
    matches.push(...tokens.filter(entry => entry.name === name).map(entry => entry.id));
    if (tokens.length < 50) break;
  }
  for (const id of matches)
    await request(fetcher, environment.CLOUDFLARE_TOKEN_ISSUER!, `/user/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (matches.length) console.info("[deploy-credentials] revoked", { run: instanceId, revoked: matches.length });
  return matches.length;
};
