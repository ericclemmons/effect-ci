import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose"

export const verifyAccess = async (token: string, issuer: string, audience: string, keys?: JWTVerifyGetKey) => {
  const url = new URL(issuer)
  if (url.protocol !== "https:" || !url.hostname.endsWith(".cloudflareaccess.com") || url.pathname !== "/") throw new Error("Invalid Access issuer")
  return jwtVerify(token, keys ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer)), {
    issuer: url.origin, audience, algorithms: ["RS256"], requiredClaims: ["exp", "iat", "sub"],
  })
}
