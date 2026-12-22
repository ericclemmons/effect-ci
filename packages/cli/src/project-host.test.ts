import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { chooseHost, hostNameFor, projectHost, projectName } from "./project-host.ts"
import { linkProject, unlinkProject } from "./push.ts"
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
const meant = (cwd: string, name?: string) => { const { name: means, asked, origin } = chooseHost(cwd, name); return { name: means, asked, origin } }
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
  assert.deepEqual(meant(at, "team"), { name: "team", asked: true, origin: undefined })
})

test("two projects, each on its own host: each one's commands go to its own", t => {
  const { repository } = folder(t)
  const shop = repository("shop", "https://github.com/me/shop.git"), blog = repository("blog", "https://github.com/me/blog.git")
  assert.deepEqual(meant(shop), { name: "effect-ci-shop", asked: false, origin: undefined })
  assert.equal(linkProject(shop, host("effect-ci-shop")), `${host("effect-ci-shop")}/git/shop.git`)
  assert.equal(linkProject(blog, host("effect-ci-blog")), `${host("effect-ci-blog")}/git/blog.git`)
  for (const [root, name] of [[shop, "effect-ci-shop"], [blog, "effect-ci-blog"]] as const) {
    assert.equal(resolveRemote({}, undefined, {}, projectHost(root)).url, host(name))
    assert.deepEqual(meant(root), { name, asked: false, origin: host(name) })
  }
  // Set up again, or another host by name: the project stays where it is.
  assert.equal(linkProject(shop, host("effect-ci-blog")), undefined)
  assert.equal(projectHost(shop), host("effect-ci-shop"))
})

test("a clone of a host keeps that host; a host elsewhere needs --name", t => {
  const { repository } = folder(t)
  assert.deepEqual(meant(repository("a", `${host("effect-ci")}/git/a.git`)), { name: "effect-ci", asked: false, origin: host("effect-ci") })
  assert.throws(() => chooseHost(repository("b", "https://ci.example.com/git/b.git"), undefined), /Pass --name/)
})

test("a project without a host has none, whichever was signed in to last; the remote of a host that is gone goes, and no other", t => {
  const { repository } = folder(t), shop = repository("shop", "https://github.com/me/shop.git")
  assert.equal(resolveRemote({}, undefined, {}, projectHost(shop)).url, undefined)
  linkProject(shop, host("effect-ci-shop"))
  assert.equal(unlinkProject(shop, "https://effect-ci-shop.other.workers.dev"), false)
  assert.equal(projectHost(shop), host("effect-ci-shop"))
  assert.equal(unlinkProject(shop, host("effect-ci-shop")), true)
  assert.equal(projectHost(shop), undefined)
})

test("each clone is the same project however its origin is written, and two folders of one name aren't; no credential is kept", t => {
  const { repository } = folder(t), ids = (cwd: string) => chooseHost(cwd, undefined).ids!
  for (const [index, origin] of ["https://github.com/Me/shop.git", "https://me:s3cret@github.com/me/shop", "git@github.com:me/shop.git", "ssh://git@github.com:22/me/shop.git"].entries())
    assert.equal(ids(repository(`clone${index}`, origin))[0], "github.com/me/shop", origin)
  const [one, two] = [ids(repository("app")), ids(repository("app2"))]
  assert.equal(one.length, 1)
  assert.notDeepEqual(one, two)
})
