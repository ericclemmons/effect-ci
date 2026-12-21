/**
 * The CLI version a host deployed from source runs in its Containers. A release commit's
 * deploy (host.yml on every main push) starts before publish.yml has put that version on
 * npm; its checks would fail with `npm error notarget`. Until it is published the host
 * runs npm's `latest`, and publish.yml's dispatch of host.yml deploys again once it is.
 */
export const publishedCliVersion = async (version: string,
  get: (url: string) => Promise<Response> = url => fetch(url, { headers: { accept: "application/json" } })): Promise<string> => {
  const registry = "https://registry.npmjs.org/effect-ci"
  if ((await get(`${registry}/${version}`)).ok) return version
  const latest = await get(`${registry}/latest`)
  if (!latest.ok) throw new Error(`effect-ci ${version} isn't on npm, and npm's latest couldn't be read (${latest.status})`)
  const { version: published } = await latest.json() as { readonly version: string }
  console.warn(`effect-ci ${version} isn't on npm yet: the host runs ${published} until publish.yml deploys it again`)
  return published
}
