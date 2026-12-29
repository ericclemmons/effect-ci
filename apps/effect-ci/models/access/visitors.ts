// Who may do what on the host: each visitor's real request, to the host's real Worker. Access and what the host asks are played here.
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Tries, Visitor } from "../../domain/access/scenes.ts";
import { deploymentToken } from "../../src/deployment-proxy.ts";
import { worker } from "../../src/standalone-run.test-support.ts";

const host = "https://ci.example", issuer = "https://acme.cloudflareaccess.com", aud = "a".repeat(64), apiToken = "made-up-host-api-token";
const [access, forger] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
const keys = { keys: [{ ...await exportJWK(access.publicKey), kid: "access", alg: "RS256" }] };
const signed = (claims: object, { audience = aud, by = access, ends = "1h" as string | number } = {}) =>
  new SignJWT({ ...claims }).setProtectedHeader({ alg: "RS256", kid: "access" }).setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime(ends).sign(by.privateKey);

const ada = { email: "ada@example.invalid" };
/** The token somebody sends along, and the Access application that let them through to the Worker, if one did. */
const visitors: Record<Visitor, () => Promise<{ readonly token?: string; readonly through?: string; readonly says?: Record<string, string> }>> = {
  "Ada, who signed in": async () => ({ token: await signed(ada), through: aud }),
  "an agent, with the host's agent token": async () => ({ token: await signed({ common_name: "agents.access" }), through: aud }),
  "a program, with the host API token": async () => ({ token: apiToken }),
  "a stranger": async () => ({}),
  "somebody who only says they are Ada": async () => ({ says: { "cf-access-authenticated-user-email": ada.email } }),
  "somebody with a sign-in they made themselves": async () => ({ token: await signed(ada, { by: forger }) }),
  "somebody who signed in to another host": async () => ({ token: await signed(ada, { audience: "b".repeat(64) }), through: "b".repeat(64) }),
  "somebody whose sign-in has ended": async () => ({ token: await signed(ada, { ends: Math.floor(Date.now() / 1000) - 60 }) }),
  "a check, with the token it deploys with": async () => ({ token: deploymentToken }),
};

const page = { "sec-fetch-site": "same-origin", origin: host }, json = { "content-type": "application/json" };
const commit = "c".repeat(40), repository = "https://example.invalid/git/effect-ci/shop.git", answer = "/runs/run-1/approvals/ci%3Adeploy%3Adeploy";
const asks: Record<Tries, { readonly path: string; readonly body?: object; readonly headers?: Record<string, string> }> = {
  "push": { path: "/git/shop.git/info/refs?service=git-receive-pack" },
  "clone": { path: "/git/shop.git/info/refs?service=git-upload-pack" },
  "browse the code": { path: "/api/artifacts/namespaces/effect-ci/repos" },
  "start a run": { path: "/runs", body: { repository, ref: "refs/heads/feature", revision: commit } },
  "follow a run": { path: "/runs/run-1" },
  "open a check's machine with ci ssh": { path: "/ssh", body: { repo: "shop", branch: "feature", commits: [commit], check: "build", accounts: [] } },
  "press Approve on a run's page": { path: answer, body: { decision: "approved" }, headers: page },
  "read the names of the secrets": { path: "/secrets" },
  "see what the host costs": { path: "/budget" },
};
const environment = { EFFECT_CI_ACCESS_ISSUER: issuer, EFFECT_CI_ACCESS_AUD: aud, EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci",
  ARTIFACTS: { list: async () => ({ repos: [], total: 0 }), get: async () => ({ [Symbol.dispose]() {}, info: async () => ({ remote: repository, defaultBranch: "main" }), createToken: async () => ({ plaintext: "made-up" }), readCommit: async () => ({ parents: [] }) }) } };

/** Whether the host does it, with the API token set on it or not. */
const does = async (visitor: Visitor, tries: Tries, hasToken: boolean): Promise<boolean> => {
  const { path, body, headers } = asks[tries], { token, through, says } = await visitors[visitor](), real = globalThis.fetch, log = console.info;
  // Everybody gets past Access to Git. Before all else it asks who somebody is.
  const git = path.startsWith("/git/"), entry = git || !through ? undefined : { aud: through };
  const sign = !token ? {} : entry ? { "cf-access-jwt-assertion": token } : { authorization: git ? `Basic ${btoa(`ci:${token}`)}` : `Bearer ${token}`, "cf-access-jwt-assertion": token };
  const index = new Proxy({}, { get: (_, method) => method === "then" ? undefined : async () => method === "budgetNotice" ? { lines: [] } : method === "budget" ? {} : undefined });
  const run = { id: "run-1", status: async () => ({ status: "waiting" }), sendEvent: async () => {} };
  const exports = { Host: { getByName: () => index }, EffectCIWorkflow: { create: async () => run, get: async () => run } };
  globalThis.fetch = (async (input: string | URL | Request) => String(input instanceof Request ? input.url : input).startsWith(issuer) ? Response.json(keys) : new Response("refs")) as typeof fetch;
  console.info = () => {};
  try {
    const { status }: Response = await worker.fetch(new Request(`${host}${path}`, { method: body ? "POST" : "GET", headers: { ...(body ? json : {}), ...headers, ...says, ...sign }, ...(body ? { body: JSON.stringify(body) } : {}) }),
      { ...environment, ...(hasToken ? { EFFECT_CI_API_TOKEN: apiToken } : {}) }, { access: entry, exports, waitUntil() {} });
    if (status < 300 === [401, 403, 404].includes(status)) throw Error(`${visitor}, ${tries}: ${status}`);
    return status < 300;
  } finally { globalThis.fetch = real; console.info = log; }
};
/** Who of everybody may. */
export const whoMay = async (tries: Tries) => {
  const let_: Visitor[] = [];
  for (const visitor of Object.keys(visitors) as Visitor[]) if (await does(visitor, tries, true)) let_.push(visitor);
  else if (await does(visitor, tries, false)) throw Error(`${visitor} may ${tries} only while the host has no API token`);
  return let_;
};
