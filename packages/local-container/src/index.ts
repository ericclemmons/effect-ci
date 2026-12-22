import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as CI from "@effect-ci/ci"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

class LocalContainerError extends Schema.TaggedError<LocalContainerError>()("LocalContainerError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  static from(cause: unknown): LocalContainerError {
    return new LocalContainerError({ message: cause instanceof Error ? cause.message : String(cause), cause })
  }
}

const containerRoot = "/workspace"

/** Run in `image`, or in an image built from `dockerfile`: the same Dockerfile a
 * workflow names with `CI.image`, so local runs and host runs share one image. */
export type RunnerOptions = {
  readonly engine?: string
  readonly root?: string
} & (
  | { readonly image: string; readonly dockerfile?: never }
  | { readonly dockerfile: URL; readonly image?: never }
)

export interface Runner extends CI.RunOptions {
  readonly dispose: () => Promise<void>
}

interface ProcessResult {
  readonly exitCode: number
  readonly stderr: string
  readonly stdout: string
}

const run = (
  executable: string,
  args: ReadonlyArray<string>,
  onOutput?: (stream: "stdout" | "stderr", text: string) => void,
): Promise<ProcessResult> => new Promise((resolve, reject) => {
  const stdout: Array<string> = []
  const stderr: Array<string> = []
  const child = spawn(executable, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
  })

  child.stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString()
    stdout.push(text)
    onOutput?.("stdout", text)
  })
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString()
    stderr.push(text)
    onOutput?.("stderr", text)
  })
  child.once("error", reject)
  child.once("close", (code) => resolve({
    exitCode: code ?? 1,
    stderr: stderr.join(""),
    stdout: stdout.join(""),
  }))
})

/** Build `dockerfile` with its directory as the context, named like the host names
 * it (`effect-ci/image-<hash>`); an unchanged Dockerfile reuses the built image. */
const buildImage = async (
  engine: string,
  dockerfile: URL,
  onOutput?: (stream: "stdout" | "stderr", text: string) => void,
): Promise<string> => {
  const path = fileURLToPath(dockerfile)
  if (!existsSync(path)) throw new CI.ImageNotFoundError({ dockerfile: path })
  const tag = `effect-ci/${CIInternal.dockerfileImageName(path)}`
  if ((await run(engine, ["image", "inspect", tag])).exitCode === 0) return tag

  const result = await run(engine, ["build", "--file", path, "--tag", tag, dirname(path)], onOutput)
  if (result.exitCode !== 0) {
    throw new Error(`Could not build ${tag} from ${path}\n${result.stderr || result.stdout}`)
  }

  return tag
}

export const makeRunner = (options: RunnerOptions): Runner => {
  const engine = options.engine ?? "docker"
  const name = `effect-ci-${process.pid}-${randomUUID().slice(0, 8)}`
  let hostRoot: string | undefined
  let started = false
  let starting: Promise<void> | undefined

  const ensureWorkspace = (workspace: CI.Workspace): void => {
    if (workspace.kind !== "remote" || workspace.id !== name) {
      throw new Error(`Workspace ${workspace.cwd} does not belong to ${name}`)
    }
  }

  const hostWorkspacePath = (workspace: CI.Workspace, path: string): string => {
    ensureWorkspace(workspace)
    if (!hostRoot) throw new Error("CI.Source.checkout must run before workspace access")
    if (isAbsolute(path) || path.split("/").includes("..")) {
      throw new Error(`Workspace path must be relative: ${path}`)
    }

    return join(hostRoot, path)
  }

  const start = async (
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
  ): Promise<void> => {
    if (!hostRoot) throw new Error("CI.Source.checkout must run before container commands")

    const image = options.dockerfile ? await buildImage(engine, options.dockerfile, onOutput) : options.image
    const result = await run(engine, [
      "run",
      "--detach",
      "--name",
      name,
      "--volume",
      `${hostRoot}:${containerRoot}`,
      "--workdir",
      containerRoot,
      image,
      "sh",
      "-lc",
      "trap : TERM INT; sleep infinity & wait",
    ])

    if (result.exitCode !== 0) {
      throw new Error(result.stderr || result.stdout || `Could not start ${name}`)
    }

    started = true
  }

  // Concurrent first commands share one build and one container.
  const ensureStarted = (
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
  ): Promise<void> => starting ??= start(onOutput).catch((error: unknown) => {
    starting = undefined
    throw error
  })

  const executeArgs = async (
    workspace: CI.Workspace,
    args: ReadonlyArray<string>,
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
  ): Promise<ProcessResult> => {
    ensureWorkspace(workspace)
    await ensureStarted(onOutput)

    return run(engine, [
      "exec",
      "--workdir",
      workspace.cwd,
      ...Object.entries(CIInternal.packageCacheEnvironment).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      name,
      ...args,
    ], onOutput)
  }

  const execute = (
    workspace: CI.Workspace,
    command: string,
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
  ): Promise<ProcessResult> => executeArgs(workspace, [
    "sh",
    "-lc",
    command,
  ], onOutput)

  return {
    env: "local-container",
    source: {
      checkout: Effect.sync(() => {
        hostRoot = options.root ?? process.cwd()

        return CI.Workspace.remote(name, containerRoot)
      }),
      reference: { kind: "local", path: options.root ?? process.cwd() },
    },
    executor: {
      execute: ({ command, onOutput, stepId, workspace }) => Effect.tryPromise({
        try: async () => {
          const result = await execute(workspace, command, onOutput)

          if (result.exitCode !== 0) {
            throw new CI.CommandError({
              stepId,
              command,
              cwd: workspace.cwd,
              exitCode: result.exitCode,
              details: result.stderr || result.stdout,
            })
          }

          return result
        },
        catch: (error) => error instanceof CI.CommandError
          ? error
          : new CI.CommandError({ stepId, command, cwd: workspace.cwd, exitCode: 1 }),
      }),
    },
    workspaceFileSystem: {
      exists: (workspace, path) => Effect.try({
        try: () => existsSync(hostWorkspacePath(workspace, path)),
        catch: LocalContainerError.from,
      }),
      readFile: (workspace, path) => Effect.try({
        try: () => {
          const target = hostWorkspacePath(workspace, path)

          return existsSync(target) ? readFileSync(target, "utf8") : undefined
        },
        catch: LocalContainerError.from,
      }),
    },
    dispose: async () => {
      if (!started) return

      await run(engine, ["rm", "--force", name])
      started = false
      starting = undefined
    },
  }
}
