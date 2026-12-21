import assert from "node:assert/strict"
import test from "node:test"
import { publishedCliVersion } from "./published-cli.ts"

// The npm registry: one document per published version, plus `latest`.
const registry = (published: ReadonlyArray<string>, latest: string) => async (url: string) => {
  const version = url.split("/").pop()!
  const found = version === "latest" ? latest : published.includes(version) ? version : undefined
  return found ? new Response(JSON.stringify({ name: "effect-ci", version: found })) : new Response("\"version not found\"", { status: 404 })
}

test("a deploy of a release commit runs the CLI npm already has, never the version publish.yml is still publishing", async () => {
  assert.equal(await publishedCliVersion("0.1.140", registry(["0.1.139"], "0.1.139")), "0.1.139",
    "0.1.140 isn't on npm yet: its checks would fail with `npm error notarget`")
  assert.equal(await publishedCliVersion("0.1.140", registry(["0.1.139", "0.1.140"], "0.1.140")), "0.1.140",
    "publish.yml's dispatch deploys again once it is")
})
