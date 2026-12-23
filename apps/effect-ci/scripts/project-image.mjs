// A project's image, as a host builds and uses it, in real Docker on x64 Linux: `node project-image.mjs <packed CLI>`
// (.github/workflows/tracer.yml). The install in `docker build` must be traced, and a check must use or refuse it.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { packageCacheEnvironment } from "@effect-ci/ci/internal"
import { useImageInstall } from "../../../packages/cloudflare/src/source-checkout.ts"
import { dependencyBase, dependencyDockerfile } from "../src/dependency-image.ts"
import { writtenBuildCommand } from "../src/host-images.ts"
import { pushCommand } from "../src/push-image.ts"
import { projectInstall, setupDone, standaloneSetup } from "../src/standalone-program.ts"

const cli = process.argv[2], image = "dependencies-0123456789ab"
const yarn = createRequire(import.meta.url).resolve("@yarnpkg/cli-dist/bin/yarn.js"), yarnPath = ".yarn/releases/yarn.cjs"
for (const [manager, install, linker] of [["pnpm", "pnpm install --frozen-lockfile"], ["npm", "npm ci"], ["yarn", "yarn install --immutable", "node-modules"], ["yarn", "yarn install --immutable", "pnp"]]) {
  const bin = linker === "pnp" ? "yarn " : "node_modules/.bin/"
  const root = mkdtempSync(join(tmpdir(), "project-image-"))
  try {
    const write = files => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) } }
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim()
    const commit = files => { write(files); git("add", "-A"); git("commit", "-qm", "c"); return git("rev-parse", "HEAD") }
    write({ "package.json": JSON.stringify({ name: "project", version: "1.0.0", private: true, dependencies: { esbuild: "0.28.2", typescript: "5.9.3" }, scripts: { postinstall: "node post.js" } }),
      "post.js": "const fs = require('node:fs'), readme = 'node_modules/typescript/README.md'; if (fs.readFileSync('config.txt', 'utf8') === 'one' && fs.existsSync(readme)) fs.appendFileSync(readme, 'EDITED'); fs.mkdirSync('made', { recursive: true }); fs.writeFileSync('made/a.txt', 'made from ' + fs.readFileSync('config.txt', 'utf8'))",
      ...(manager === "pnpm" ? { "pnpm-workspace.yaml": "onlyBuiltDependencies: [esbuild]\nallowBuilds:\n  esbuild: true\n" } : {}),
      "config.txt": "one", "readme.md": "1", ".gitignore": "node_modules\nmade\n.effect-ci\nci/cli.tgz\norigin.bundle\n.pnp.*\n.yarn/*\n!.yarn/releases\n",
      ...(linker ? { "yarn.lock": "", ".yarnrc.yml": `yarnPath: ${yarnPath}\nnodeLinker: ${linker}\nenableScripts: true\nenableTelemetry: false\n`, [yarnPath]: readFileSync(yarn) } : {}),
      // The host's image with this checkout's CLI instead of a published one.
      "ci/Dockerfile": `FROM ${dependencyBase}\nCOPY cli.tgz /cli.tgz\nENV IMAGE_ONLY=1\nRUN npm install --global --no-fund --no-audit --loglevel=error /cli.tgz && rm /cli.tgz\n` })
    copyFileSync(cli, join(root, "ci/cli.tgz"))
    if (linker) execFileSync(process.execPath, [yarnPath, "install", "--mode=update-lockfile", "--no-immutable"], { cwd: root, stdio: "inherit" })
    else execFileSync(manager, manager === "pnpm" ? ["install", "--lockfile-only"] : ["install", "--package-lock-only", "--ignore-scripts"], { cwd: root, stdio: "inherit" })
    git("init", "-q", "-b", "main")
    const landed = commit({}), base = { image: "image-0123456789ab", path: "ci/Dockerfile", name: "base" }
    // As a host's checkout: without what making the lockfile left (Yarn's `.yarn/install-state.gz`).
    git("clean", "-ffdxq", "--exclude=/ci/cli.tgz")
    const started = Date.now()
    const built = spawnSync("sh", ["-c", writtenBuildCommand(image, dependencyDockerfile({ key: "a", cliVersion: "latest", setup: standaloneSetup("latest"), base }, install), base)], { cwd: root, encoding: "utf8", env: { ...process.env, BUILDKIT_PROGRESS: "plain" } })
    console.log(built.stdout.slice(-3000), built.stderr.slice(-6000))
    assert.equal(built.status, 0)
    assert.match(built.stdout + built.stderr, /commits that change nothing this install read use it/, "it was traced")
    console.log(`${manager} ${linker ?? ""}: built in ${Date.now() - started} ms, ${execFileSync("docker", ["image", "inspect", "--format", "{{.Size}}", `effect-ci/${image}`], { encoding: "utf8" }).trim()} bytes`)
    console.log(execFileSync("docker", ["history", "--format", "{{.Size}}\t{{printf \"%.90s\" .CreatedBy}}", `effect-ci/${image}`], { encoding: "utf8" }))
    // Pushed as a host does, to a registry here, and started from there.
    if (manager === "pnpm") {
      const registry = execFileSync("docker", ["run", "--detach", "--rm", "--publish", "127.0.0.1:5000:5000", "registry:2"], { encoding: "utf8" }).trim(), repository = "127.0.0.1:5000/account/images"
      const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim()
      try {
        execFileSync("curl", ["-sf", "--retry", "20", "--retry-connrefused", "--retry-delay", "1", "http://127.0.0.1:5000/v2/"])
        const began = Date.now()
        console.log(execFileSync("sh", ["-c", pushCommand(image, "pushed")], { encoding: "utf8", env: { ...process.env, EFFECT_CI_REGISTRY_USER: "user", EFFECT_CI_REGISTRY_PASSWORD: "none", EFFECT_CI_REGISTRY_REPOSITORY: repository } }), `${Date.now() - began} ms`)
        const id = docker("image", "inspect", "--format", "{{json .RootFS.Layers}} {{json .Config}}", `effect-ci/${image}`), before = Date.now()
        docker("tag", `effect-ci/${image}`, `${repository}:docker`); docker("push", "--quiet", `${repository}:docker`)
        console.log(`docker push: ${Date.now() - before} ms`)
        // Its layers unpacked anew, not the ones built here.
        docker("image", "rm", "--force", `effect-ci/${image}`, `${repository}:docker`); docker("builder", "prune", "--all", "--force")
        docker("pull", "--quiet", `${repository}:pushed`)
        assert.equal(docker("image", "inspect", "--format", "{{json .RootFS.Layers}} {{json .Config}}", `${repository}:pushed`), id, "the same layers and settings")
        assert.equal(docker("run", "--rm", "--user", "node", `${repository}:pushed`, "/workspace/repository/node_modules/.bin/tsc", "--version"), "Version 5.9.3")
        docker("tag", `${repository}:pushed`, `effect-ci/${image}`)
      } finally { docker("stop", registry) }
    }
    assert.match(execFileSync("docker", ["run", "--rm", `effect-ci/${image}`, "cat", setupDone], { encoding: "utf8" }), /^[0-9a-f]{64} latest\n$/, "a check's Container sets up nothing in it")
    // The record itself: what the project's own script read.
    const record = JSON.parse(execFileSync("docker", ["run", "--rm", `effect-ci/${image}`, "cat", "/workspace/.effect-ci-image-install.json"], { encoding: "utf8" }))
    console.log(JSON.stringify({ never: record.never, untraced: record.trace.untraced, reads: record.reads, outside: record.outside }))
    assert.ok(record.reads.files["config.txt"] && record.reads.files["post.js"])
    const check = revision => {
      const script = ["set -e", "cd /workspace/repository", "git init -q", "git fetch -q /origin.bundle main", "git checkout -q --force --detach FETCH_HEAD",
        `( set -- "$PWD"; ${useImageInstall} )`, "s=$(date +%s%3N)", projectInstall(install), 'echo "took $(( $(date +%s%3N) - s )) ms"', "cat made/a.txt; echo", `${bin}tsc --version`, `${bin}esbuild --version`,
        ...(linker === "pnp" ? [] : ["tail -c 6 node_modules/typescript/README.md"])].join("\n")
      git("bundle", "create", "-q", "origin.bundle", "main")
      chmodSync(root, 0o755)
      // As Cloudflare's `exec` starts it: of its image's variables it gets PATH only, and otherwise what the host passes.
      // (`docker run` and `docker exec` give it all of them.)
      const given = { ...packageCacheEnvironment, EFFECT_CI_DEPENDENCY_KEY: "a", EFFECT_CI_REVISION: revision, GITHUB_REF: "refs/heads/x", CLOUDFLARE_LOCATION: "here", NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt" }
      const { status, stdout, stderr } = spawnSync("docker", ["run", "--rm", "--user", "node", "--volume", `${root}/origin.bundle:/origin.bundle:ro`, `effect-ci/${image}`, "sh", "-c", 'exec env -i PATH="$PATH" "$@"', "sh",
        ...Object.entries(given).map(([name, value]) => `${name}=${value}`), "sh", "-c", script], { encoding: "utf8" })
      console.log(`--- ${manager} ${linker ?? ""} ${revision.slice(0, 7)}\n${stdout}${stderr}`)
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
    // The image's install edited a package; this commit's doesn't.
    if (linker !== "pnp") { assert.match(readme, /EDITED/); assert.doesNotMatch(config, /EDITED/) }
  } finally { rmSync(root, { recursive: true, force: true }) }
}
