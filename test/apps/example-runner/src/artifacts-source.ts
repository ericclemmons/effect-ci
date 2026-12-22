import * as Cloudflare from "@effect-ci/cloudflare"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import { readArtifactSource } from "../../../../packages/cloudflare/src/artifacts-source.ts"
import workflow from "../../../../examples/artifacts-source/.agents/ci.ts"

class ArtifactsSourceError extends Schema.TaggedError<ArtifactsSourceError>()("ArtifactsSourceError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  static from(cause: unknown): ArtifactsSourceError {
    return new ArtifactsSourceError({ message: cause instanceof Error ? cause.message : String(cause), cause })
  }
}

/** Legacy shared-host adapter: new deployments are owned by examples/artifacts-source. Preserve old run history. */
export class ArtifactsSourceWorkflow extends WorkflowEntrypoint<{ ARTIFACTS: Artifacts }, Cloudflare.WorkflowParameters> {
  override async run(event: Readonly<WorkflowEvent<Cloudflare.WorkflowParameters>>, step: WorkflowStep) {
    const binding = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace }).WorkspaceContainer
    const container = { image: "workspace", instance: "standard-1" } as const
    const runner = Cloudflare.makeRunner({ binding, step, workspaceId: event.instanceId,
      repository: event.payload.repository, revision: event.payload.revision, container, reuseWorkspace: false })
    const source: CI.SourceService = {
      reference: { kind: "artifact", name: event.payload.repository, digest: event.payload.revision },
      checkout: Effect.tryPromise({
        try: async () => {
          await step.do("source:artifacts", async () => {
            using repo = await this.env.ARTIFACTS.get(event.payload.repository)
            const files = await readArtifactSource(repo, event.payload.revision, "examples/artifacts-source")
            const workspace = binding.getByName(event.instanceId) as unknown as Cloudflare.WorkspaceContainer
            await workspace.materializeSource(files, container)
          })
          return CI.Workspace.remote(event.instanceId, "/workspace/repository")
        }, catch: ArtifactsSourceError.from,
      }),
    }
    return (await CI.runPromise(workflow, { ci: true, env: "cloudflare", output: "silent", source,
      executor: runner.executor,
      workspaceFileSystem: runner.fileSystem, workspacePersistence: runner.persistence })).plan
  }
}
