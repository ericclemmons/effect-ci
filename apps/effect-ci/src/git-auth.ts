// Cloudflare Access skips /git/* (the host's "git" Access application bypasses it),
// so a plain `git push` reaches the Worker and the Worker checks the sign-in itself.
// Git sends it as HTTP Basic (from `effect-ci git-credential`); the password is the
// host's Access token (the JWT `effect-ci login` holds) or the host API token.
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface GitAuthEnvironment {
  /** The host's Access application: tokens must carry this audience. */
  readonly EFFECT_CI_ACCESS_AUD?: string;
  /** The Access team that signs the app's JWTs, `https://<team>.cloudflareaccess.com` (setup writes it). */
  readonly EFFECT_CI_ACCESS_ISSUER?: string;
  /** The host API token, when the operator configured one. */
  readonly EFFECT_CI_API_TOKEN?: string;
}

const accessIssuer = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/;

/** The issuer from Access's login redirect (`https://<team>.cloudflareaccess.com/cdn-cgi/access/login/…`). */
export const accessIssuerFromLogin = (location: string | null | undefined): string | undefined => {
  try {
    const url = new URL(location ?? "");
    return url.pathname.startsWith("/cdn-cgi/access/login/") && accessIssuer.test(url.origin) ? url.origin : undefined;
  } catch { return undefined; }
};
const keySets = new Map<string, JWTVerifyGetKey>();
const remoteKeys = (issuer: string) => {
  let keys = keySets.get(issuer);
  if (!keys) keySets.set(issuer, keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)));
  return keys;
};

/** The token a Git request carries: Basic password, Bearer, or Access's own headers. */
export const gitToken = (request: Request): string | undefined => {
  const authorization = request.headers.get("authorization") ?? "";
  const [scheme, value = ""] = authorization.split(" ", 2);
  if (scheme?.toLowerCase() === "basic") {
    try {
      const decoded = atob(value.trim());
      const password = decoded.slice(decoded.indexOf(":") + 1);
      if (decoded.includes(":") && password) return password;
    } catch { /* not base64 */ }
    return undefined;
  }
  if (scheme?.toLowerCase() === "bearer" && value.trim()) return value.trim();
  return request.headers.get("cf-access-token") ?? request.headers.get("cf-access-jwt-assertion") ?? undefined;
};

const sameText = (left: string, right: string) => {
  const a = new TextEncoder().encode(left), b = new TextEncoder().encode(right);
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a[index]! ^ b[index]!;
  return difference === 0;
};

export type GitSignIn =
  | { readonly ok: true; readonly identity: string }
  | { readonly ok: false; readonly reason: string };

/** Who sent a request Access let through, by its signed token (the team's keys, this host's audience, unexpired): a person's
 * email, or no `person` for a service token. Undefined without such a token: a header alone says nothing. */
export const accessIdentity = async (request: Request, environment: GitAuthEnvironment,
  keys: (issuer: string) => JWTVerifyGetKey = remoteKeys): Promise<{ readonly person?: string } | undefined> => {
  const token = request.headers.get("cf-access-jwt-assertion"), issuer = environment.EFFECT_CI_ACCESS_ISSUER, audience = environment.EFFECT_CI_ACCESS_AUD;
  if (!token || !audience || !issuer || !accessIssuer.test(issuer)) return undefined;
  try {
    const { payload } = await jwtVerify(token, keys(issuer), { issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp"] });
    return typeof payload.email === "string" && payload.email && !payload.common_name ? { person: payload.email } : {};
  } catch { return undefined; }
};

/** Verify a Git request's sign-in: the API token, or an Access JWT whose signature
 * (the issuing team's keys), audience (this host's Access app) and lifetime hold. */
export const verifyGitSignIn = async (request: Request, environment: GitAuthEnvironment,
  keys: (issuer: string) => JWTVerifyGetKey = remoteKeys): Promise<GitSignIn> => {
  const token = gitToken(request);
  if (!token) return { ok: false, reason: "no credentials" };
  if (environment.EFFECT_CI_API_TOKEN && sameText(token, environment.EFFECT_CI_API_TOKEN)) return { ok: true, identity: "api-token" };
  const audience = environment.EFFECT_CI_ACCESS_AUD;
  const pinned = environment.EFFECT_CI_ACCESS_ISSUER;
  if (!audience || !pinned || !accessIssuer.test(pinned)) return { ok: false, reason: "this host has no Access application" };
  let issuer: unknown;  // only compared; keys come from the pinned issuer
  try { issuer = decodeJwt(token).iss; } catch { return { ok: false, reason: "not a host token" }; }
  if (issuer !== pinned) return { ok: false, reason: "not this host's Access token" };
  try {
    const { payload } = await jwtVerify(token, keys(pinned), { issuer: pinned, audience, algorithms: ["RS256"] });
    const identity = typeof payload.email === "string" ? payload.email
      : typeof payload.common_name === "string" ? `service-token:${payload.common_name}` : String(payload.sub ?? "access");
    return { ok: true, identity };
  } catch (error) {
    return { ok: false, reason: (error as { code?: unknown }).code === "ERR_JWT_EXPIRED" ? "the token expired" : "the token did not verify" };
  }
};
