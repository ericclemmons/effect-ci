// npm lists a release as `latest` minutes before its download answers. A test's copy of an example that asks for
// `latest` would fail to install then, so it names the newest release that installs. The example itself keeps `latest`.
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const registry = "https://registry.npmjs.org"

/** The newest effect-ci npm lists whose download works. Undefined when npm can't say. */
export const downloadableRelease = async (ask: typeof fetch = fetch): Promise<string | undefined> => {
  const answers = async (url: string) => (await ask(url, { method: "HEAD", signal: AbortSignal.timeout(15_000) })).ok
  try {
    const listed = await ask(`${registry}/effect-ci?t=${Date.now()}`, { signal: AbortSignal.timeout(15_000) })
    const { time, versions } = (await listed.json()) as { readonly time: Readonly<Record<string, string>>; readonly versions: Readonly<Record<string, unknown>> }
    const newest = Object.keys(versions).sort((a, b) => time[b]!.localeCompare(time[a]!))
    for (const version of newest.slice(0, 10)) {
      const download = `${registry}/effect-ci/-/effect-ci-${version}.tgz`
      // A fresh query first: asking for the plain address too early makes npm's CDN keep its 404 for five minutes, for
      // everyone. Then the plain one, as an install asks it: a 404 from before may still be kept there.
      if (await answers(`${download}?t=${Date.now()}`) && await answers(download)) return version
    }
  } catch { /* The install says what's wrong. */ }
  return undefined
}

/** Names that release in the package.json of `project`, a copy of an example, where it asks for `latest`. */
export const nameDownloadableRelease = async (project: string): Promise<void> => {
  const file = join(project, "package.json"), text = readFileSync(file, "utf8"), latest = '"effect-ci": "latest"'
  const version = text.includes(latest) ? await downloadableRelease() : undefined
  if (!version) return
  console.log(`${project}: effect-ci ${version}, the newest release npm serves`)
  writeFileSync(file, text.replace(latest, `"effect-ci": "${version}"`))
}
