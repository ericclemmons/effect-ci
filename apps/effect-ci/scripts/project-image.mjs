// A project's image, as a host builds and uses it, in real Docker on x64 Linux: `node project-image.mjs <packed CLI>`
// (.github/workflows/tracer.yml). The install in `docker build` must be traced, and a check must use or refuse it.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { packageCacheEnvironment } from "@effect-ci/ci/internal"
import { useImageInstall } from "../../../packages/cloudflare/src/source-checkout.ts"
import { dependencyBase, dependencyDockerfile } from "../src/dependency-image.ts"
import { writtenBuildCommand } from "../src/host-images.ts"
import { projectInstall } from "../src/standalone-program.ts"

const cli = process.argv[2], image = "dependencies-0123456789ab"
for (const [manager, install] of [["pnpm", "pnpm install --frozen-lockfile"], ["npm", "npm ci"]]) {
  const root = mkdtempSync(join(tmpdir(), "project-image-"))
  try {
    const write = files => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) } }
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim()
    const commit = files => { write(files); git("add", "-A"); git("commit", "-qm", "c"); return git("rev-parse", "HEAD") }
    write({ "package.json": JSON.stringify({ name: "project", version: "1.0.0", private: true, dependencies: { esbuild: "0.28.2", typescript: "5.9.3" }, scripts: { postinstall: "node post.js" } }),
      "post.js": "const fs = require('node:fs'); fs.mkdirSync('made', { recursive: true }); fs.writeFileSync('made/a.txt', 'made from ' + fs.readFileSync('config.txt', 'utf8'))",
      ...(manager === "pnpm" ? { "pnpm-workspace.yaml": "onlyBuiltDependencies: [esbuild]\nallowBuilds:\n  esbuild: true\n" } : {}),
      "config.txt": "one", "readme.md": "1", ".gitignore": "node_modules\nmade\n.effect-ci\nci/cli.tgz\norigin.bundle\n",
      // The host's image with this checkout's CLI instead of a published one.
      "ci/Dockerfile": `FROM ${dependencyBase}\nCOPY cli.tgz /cli.tgz\nENV IMAGE_ONLY=1\nRUN npm install --global --no-fund --no-audit --loglevel=error /cli.tgz && rm /cli.tgz\n` })
    copyFileSync(cli, join(root, "ci/cli.tgz"))
    execFileSync(manager, manager === "pnpm" ? ["install", "--lockfile-only"] : ["install", "--package-lock-only", "--ignore-scripts"], { cwd: root, stdio: "inherit" })
    git("init", "-q", "-b", "main")
    const landed = commit({}), base = { image: "image-0123456789ab", path: "ci/Dockerfile", name: "base" }
    const started = Date.now()
    const built = spawnSync("sh", ["-c", writtenBuildCommand(image, dependencyDockerfile({ key: "a", cliVersion: "latest", base }, install), base)], { cwd: root, encoding: "utf8", env: { ...process.env, BUILDKIT_PROGRESS: "plain" } })
    console.log(built.stdout.slice(-3000), built.stderr.slice(-6000))
    assert.equal(built.status, 0)
    assert.match(built.stdout + built.stderr, /commits that change nothing this install read use it/, "it was traced")
    console.log(`${manager}: built in ${Date.now() - started} ms, ${execFileSync("docker", ["image", "inspect", "--format", "{{.Size}}", `effect-ci/${image}`], { encoding: "utf8" }).trim()} bytes`)
    console.log(execFileSync("docker", ["history", "--format", "{{.Size}}\t{{printf \"%.90s\" .CreatedBy}}", `effect-ci/${image}`], { encoding: "utf8" }))
    // What a pull moves.
    if (manager === "pnpm") console.log(execFileSync("sh", ["-c", `docker save effect-ci/${image} | gzip -1 | wc -c`], { encoding: "utf8" }).trim(), "bytes compressed")
    // The record itself: what the project's own script read.
    const record = JSON.parse(execFileSync("docker", ["run", "--rm", `effect-ci/${image}`, "cat", "/workspace/.effect-ci-image-install.json"], { encoding: "utf8" }))
    console.log(JSON.stringify({ never: record.never, untraced: record.trace.untraced, reads: record.reads, outside: record.outside, variables: record.variables.split("\n").map(line => line.split("=")[0]) }))
    assert.doesNotMatch(record.variables, /NODE_VERSION|YARN_VERSION|IMAGE_ONLY/, "what only the image declares")
    assert.ok(record.reads.files["config.txt"] && record.reads.files["post.js"])
    const check = revision => {
      const script = ["set -e", "cd /workspace/repository", "git init -q", "git fetch -q /origin.bundle main", "git checkout -q --force --detach FETCH_HEAD",
        `( set -- "$PWD"; ${useImageInstall} )`, "s=$(date +%s%3N)", projectInstall(install), 'echo "took $(( $(date +%s%3N) - s )) ms"', "cat made/a.txt; echo", "node_modules/.bin/tsc --version", "node_modules/.bin/esbuild --version"].join("\n")
      git("bundle", "create", "-q", "origin.bundle", "main")
      chmodSync(root, 0o755)
      // As Cloudflare's `exec` starts it: of its image's variables it gets PATH only, and otherwise what the host passes.
      // (`docker run` and `docker exec` give it all of them.)
      const given = { ...packageCacheEnvironment, EFFECT_CI_DEPENDENCY_KEY: "a", EFFECT_CI_REVISION: revision, GITHUB_REF: "refs/heads/x", CLOUDFLARE_LOCATION: "here", NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt" }
      const { status, stdout, stderr } = spawnSync("docker", ["run", "--rm", "--user", "node", "--volume", `${root}/origin.bundle:/origin.bundle:ro`, `effect-ci/${image}`, "sh", "-c", 'exec env -i PATH="$PATH" "$@"', "sh",
        ...Object.entries(given).map(([name, value]) => `${name}=${value}`), "sh", "-c", script], { encoding: "utf8" })
      console.log(`--- ${manager} ${revision.slice(0, 7)}\n${stdout}${stderr}`)
      assert.equal(status, 0)
      return stdout + stderr
    }
    check(landed)
    const readme = check(commit({ "readme.md": "2", "src/new.js": "1" }))
    assert.match(readme, /dependencies: from the project's image, no install/)
    assert.match(readme, /made from one/)
    const config = check(commit({ "config.txt": "two" }))
    assert.match(config, /installing here: config\.txt changed since the project's image was built/)
    assert.match(config, /made from two/)
  } finally { rmSync(root, { recursive: true, force: true }) }
}
