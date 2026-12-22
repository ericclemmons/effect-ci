import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { chooseHost, hostNameFor, projectHost, projectName } from "./project-host.ts"
import { linkProject } from "./push.ts"
import { resolveRemote } from "./remote-config.ts"

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
const folder = (t: TestContext) => {
  const at = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-projects-")))
  t.after(() => rmSync(at, { recursive: true, force: true }))
  return { at, repository: (name: string, origin?: string) => {
    const root = join(at, name)
    mkdirSync(root)
    git(root, "init", "-q")
    if (origin) git(root, "remote", "add", "origin", origin)
    return root
  } }
}
const host = (name: string) => `https://${name}.me.workers.dev`

test("a host's name is made of the project's, within what Cloudflare allows", () => {
  for (const [project, name] of [["shop", "effect-ci-shop"], ["My.Shop_2", "effect-ci-my-shop-2"], ["Café", "effect-ci-cafe"], ["-x-", "effect-ci-x"],
    ["effect-ci", "effect-ci"], ["effect-ci-shop", "effect-ci-shop"], ["effect-cinema", "effect-ci-effect-cinema"], ["例", undefined], ["..", undefined]] as const)
    assert.equal(hostNameFor(project), name, project)
  const [one, two] = [hostNameFor("a".repeat(60) + "1")!, hostNameFor("a".repeat(60) + "2")!]
  assert.notEqual(one, two)
  for (const name of [one, two, hostNameFor("a".repeat(31) + "-".repeat(3) + "b".repeat(40))!]) assert.match(name, /^[a-z][a-z0-9-]{0,48}[a-z0-9]$/)
})

test("a project is called what origin calls it, else its folder, also from a worktree or a subfolder", t => {
  const { at, repository } = folder(t)
  assert.equal(projectName(repository("one", "https://github.com/me/shop.git")), "shop")
  assert.equal(projectName(repository("two", "git@github.com:shop2.git")), "shop2")
  const root = repository("three")
  git(root, "-c", "user.name=a", "-c", "user.email=a@example.invalid", "commit", "-q", "--allow-empty", "-m", "x")
  git(root, "worktree", "add", "-q", join(at, "elsewhere"))
  mkdirSync(join(root, "sub"))
  assert.deepEqual([root, join(root, "sub"), join(at, "elsewhere")].map(projectName), ["three", "three", "three"])
  assert.equal(projectName(at), undefined)
  assert.throws(() => chooseHost(at, undefined), /Run this in your project's Git repository/)
  assert.deepEqual(chooseHost(at, "team"), { name: "team", unclaimed: false })
})

test("two projects, each on its own host: each one's commands go to its own, whichever was signed in to last", t => {
  const { repository } = folder(t)
  const shop = repository("shop", "https://github.com/me/shop.git"), blog = repository("blog", "https://github.com/me/blog.git")
  assert.deepEqual(chooseHost(shop, undefined), { name: "effect-ci-shop", unclaimed: true })
  assert.equal(linkProject(shop, host("effect-ci-shop")), `${host("effect-ci-shop")}/git/shop.git`)
  assert.equal(linkProject(blog, host("effect-ci-blog")), `${host("effect-ci-blog")}/git/blog.git`)
  const lastLogin = { remoteUrl: host("effect-ci-blog") }
  for (const [root, name] of [[shop, "effect-ci-shop"], [blog, "effect-ci-blog"]] as const) {
    assert.equal(resolveRemote({}, undefined, {}, lastLogin, projectHost(root)).url, host(name))
    assert.deepEqual(chooseHost(root, undefined), { name, unclaimed: false })
  }
  // Set up again, or another host by name: the project stays where it is.
  assert.equal(linkProject(shop, host("effect-ci-blog")), undefined)
  assert.equal(projectHost(shop), host("effect-ci-shop"))
})

test("a clone of a host keeps that host; a host elsewhere needs --name", t => {
  const { repository } = folder(t)
  assert.deepEqual(chooseHost(repository("a", `${host("effect-ci")}/git/a.git`), undefined), { name: "effect-ci", unclaimed: false })
  assert.throws(() => chooseHost(repository("b", "https://ci.example.com/git/b.git"), undefined), /Pass --name/)
})
