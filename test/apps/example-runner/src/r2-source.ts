import * as Cloudflare from "@effect-ci/cloudflare"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import { readR2Source } from "../../../../packages/cloudflare/src/r2-source.ts"
import workflow from "../../../../examples/r2-source/.agents/ci.ts"

class R2SourceError extends Schema.TaggedError<R2SourceError>()("R2SourceError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  static from(cause: unknown): R2SourceError {
    return new R2SourceError({ message: cause instanceof Error ? cause.message : String(cause), cause })
  }
}

export class R2SourceWorkflow extends WorkflowEntrypoint<{ SOURCE_BUCKET: R2Bucket }, Cloudflare.WorkflowParameters> {
  override async run(event: Readonly<WorkflowEvent<Cloudflare.WorkflowParameters>>, step: WorkflowStep) {
    const binding = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace }).WorkspaceContainer
    const container = { image: "workspace", instance: "standard-1" } as const
    const runner = Cloudflare.makeRunner({ binding, step, workspaceId: event.instanceId,
      repository: event.payload.repository, revision: event.payload.revision, container, reuseWorkspace: false })
    const source: CI.SourceService = {
      reference: { kind: "r2", bucket: "effect-ci-example-source", key: event.payload.repository, digest: event.payload.revision },
      checkout: Effect.tryPromise({
        try: async () => {
          await step.do("source:r2", async () => {
            const files = await readR2Source(this.env.SOURCE_BUCKET, event.payload.repository, event.payload.revision)
            const workspace = binding.getByName(event.instanceId) as unknown as Cloudflare.WorkspaceContainer
            await workspace.materializeSource(files, container)
          })
          return CI.Workspace.remote(event.instanceId, "/workspace/repository")
        }, catch: R2SourceError.from,
      }),
    }
    return (await CI.runPromise(workflow, { ci: true, env: "cloudflare", output: "silent", source,
      executor: runner.executor,
      workspaceFileSystem: runner.fileSystem, workspacePersistence: runner.persistence })).plan
  }
}
