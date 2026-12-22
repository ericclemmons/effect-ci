// Kept free of the cf auth client so tests can import it.
export const LOGIN_HINT = "Run `cf auth login`, then `ci setup` again. No `cf` yet? npm i -g cf"

/** A plain setup creates one account API token (Containers). A login that can't manage account
 * tokens still deploys a new host, without image builds and snapshot deletes, and says how to fix it.
 * On a host that has the token (`existing`), that deploy would delete it: setup stops instead. */
export const containersTokenAllowed = async (token: string, accountId: string, existing = false, log: (line: string) => void = console.error, fetcher: typeof fetch = fetch) => {
  const response = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens?per_page=1`, { headers: { authorization: `Bearer ${token}` } })
  if (response.ok) return true
  if (response.status === 400 || response.status === 401) throw Error(`The Cloudflare login is expired or invalid. ${LOGIN_HINT}`)
  if (existing) throw Error(`This login can't manage account API tokens (HTTP ${response.status}), so setup would delete the host's Containers token, which builds CI.images. Nothing was changed. Log in with cf's default scopes, then rerun setup:
  cf auth login --force`)
  log(`Setup skipped the host's Containers token: this login can't manage account API tokens (HTTP ${response.status}). Runs can't build a CI.image the host lacks, and stale Container snapshots wait for Cloudflare's 30-day expiry. To add it, log in with cf's default scopes (they include account_api_tokens), then rerun setup:
  cf auth login --force`)
  return false
}
