#!/usr/bin/env node
// The same image and checks on your machine, with Docker: no Cloudflare account.
//
//   node scripts/local.ts <commit>...
//
// For each commit: name the image as CI.image does (project/Dockerfile and the
// files it copies, read from that commit), build it only when Docker lacks that
// name, then run every check in its own fresh container from the image. Each one
// checks the commit out (the project's files, from git) and installs offline from
// the image's store, as a fork does on the Cloudflare runner.
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { dockerfileImageName } from "@effect-ci/ci/internal"
import { checks, install } from "../src/workflow.ts"

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..")
const project = "examples/image-fanout/project"
const commits = process.argv.slice(2)
if (!commits.length) throw Error("Usage: node scripts/local.ts <commit>...")

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const docker = (args: ReadonlyArray<string>, input?: Buffer) => new Promise<{ code: number; output: string }>(resolve => {
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] })
  let output = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stderr.on("data", chunk => { output += chunk })
  child.on("close", code => resolve({ code: code ?? 1, output }))
  child.stdin.end(input)
})

for (const commit of commits) {
  const revision = execFileSync("git", ["rev-parse", commit], { cwd: root, encoding: "utf8" }).trim()
  // The project's files at that commit: what a checkout of it holds.
  const archive = execFileSync("git", ["archive", "--format=tar", `${revision}:${project}`], { cwd: root, maxBuffer: 1 << 28 })
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "image-fanout-"))
  let image: string, tag: string
  try {
    execFileSync("tar", ["-x", "-C", checkout], { input: archive })
    image = dockerfileImageName(path.join(checkout, "Dockerfile"))
    tag = `effect-ci-local/${image}`
    console.log(`${revision.slice(0, 8)}: project/Dockerfile + the files it copies → ${image}`)
    if ((await docker(["image", "inspect", tag])).code === 0) console.log(`  ${image}: reused, Docker has it`)
    else {
      const started = Date.now()
      const built = await docker(["build", "--quiet", "--tag", tag, checkout])
      if (built.code !== 0) throw Error(`docker build failed:\n${built.output.slice(-3000)}`)
      console.log(`  ${image}: built in ${seconds(Date.now() - started)}`)
    }
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true })
  }
  const started = Date.now()
  const results = await Promise.all(checks.map(async check => {
    const begin = Date.now()
    const ran = await docker(["run", "--rm", "-i", tag, "sh", "-c",
      `set -e; mkdir -p /workspace/repository && cd /workspace/repository && tar -x && ${install} >/dev/null && pnpm ${check}`], archive)
    return { check, code: ran.code, ms: Date.now() - begin, output: ran.output }
  }))
  for (const result of results) {
    console.log(`    ${result.check.padEnd(10)} ${result.code === 0 ? "passed" : `failed (${result.code})`} in ${seconds(result.ms)}`)
    if (result.code !== 0) console.log(result.output.slice(-1500))
  }
  console.log(`  checks: ${seconds(Date.now() - started)}, each in its own container`)
}
