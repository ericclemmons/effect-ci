import { resolve } from "node:path"
import { copyFile, writeFile } from "node:fs/promises"
import { hostedPath, loadReadiness, snapshotPath } from "../src/readiness.mjs"
import {
  cleanBuildOutputDir,
  readBuildOutput,
  writeAssets,
  writeRootConfig,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils"
import config from "../cloudflare.config.ts"

const root = resolve(import.meta.dirname, "..")
await copyFile(snapshotPath, resolve(root, "dist/readiness.json"))
await copyFile(hostedPath, resolve(root, "dist/hosted.json"))
// The commit these docs were built from: the next publish must not be older (snapshot.mjs).
await writeFile(resolve(root, "dist/commit.json"), JSON.stringify({ sha: process.env.DOCS_COMMIT || (await loadReadiness()).sha }))
await cleanBuildOutputDir(root)
await writeRootConfig({ root, buildContext: { isPreview: false, mode: undefined } })
await writeWorkerConfig({ root, config: config.worker })
await writeAssets({ root, sourceDirectory: resolve(root, "dist") })
await readBuildOutput(root)
