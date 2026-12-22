// Stages the tarball once. A rerun finds it staged or published; npm refuses a different one with the same version.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"))
const tarball = `${name.replace("@", "").replace("/", "-")}-${version}.tgz` // as `npm pack` names it
const shasum = createHash("sha1").update(readFileSync(tarball)).digest("hex")
const npm = (...args) => execFileSync("npm", [...args, "--userconfig", "ci.npmrc", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })

const isPublished = () => {
  try {
    return JSON.parse(npm("view", `${name}@${version}`, "dist.shasum", "--loglevel", "silent")) === shasum
  } catch {
    return false // npm doesn't have this version
  }
}
const stageId = () => {
  const waiting = JSON.parse(npm("stage", "list", name)).find((item) => item.version === version && item.shasum === shasum)
  return waiting?.id ?? Object.values(JSON.parse(npm("stage", "publish", tarball)))[0].stageId
}

console.log(JSON.stringify({ id: `${name}@${version}`, ...(isPublished() ? {} : { stageId: stageId() }) }))
