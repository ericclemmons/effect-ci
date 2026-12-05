import { oidc, repositoryRegistry, commandEnvironment } from "./oidc.ts";
import { operatorRemote, workloadRemote, enrollWorkload } from "./remote-identity.ts";
import type { OidcEnvironment } from "./oidc-repositories.ts";
export { TokenLease, OidcRepositories } from "./oidc.ts";
import * as GitHubCloudflare from "@effect-ci-testbed/github-cloudflare";
import { standaloneContainerOptions, standaloneProgram } from "./standalone-program.ts";
import { projectCapabilities, projectSelection } from "./project-runner.ts";
import { artifactsCapability, artifactsCheckout, startArtifactsRun, startArtifactsRuns, type ArtifactsEnvironment } from "./artifacts-push.ts";

export { WorkspaceContainer, GitCheckoutOutbound } from "@effect-ci-testbed/github-cloudflare";

// No demo enrollment, Slack destination, release/repair binding or external
// Worker is imported. The installed App and API token establish the host boundary.
const ci = GitHubCloudflare.worker({
  // The whole project workflow is discoverable inside the workspace. Do not
  // advertise a guessed fixed target list before reading an authored workflow.
  remoteTargetDiscovery: "project",
  remoteResult: true,
  remoteAuthentication: ["api-token", "cloudflare-access-identity", "github-oidc", "hosted-workload"],
});

const effectCIWorkflow = (context: ExecutionContext) =>
  (context.exports as unknown as { EffectCIWorkflow: Workflow<GitHubCloudflare.WorkflowParameters> }).EffectCIWorkflow;

export default {
  async fetch(request: Request, environment: GitHubCloudflare.WorkerEnvironment & OidcEnvironment & ArtifactsEnvironment, context: ExecutionContext) {
    const path = new URL(request.url).pathname;
    const forward = async (verified: Request, auth: OidcEnvironment) =>
      projectCapabilities(verified, await ci.fetch(verified, { ...environment, ...auth }, context), artifactsCapability(environment));
    if (path === "/api/oidc/repositories" && request.method === "POST") return enrollWorkload(request, environment, repositoryRegistry(context));
    if (path.startsWith("/api/")) return workloadRemote(request, environment, repositoryRegistry(context), forward);
    if (path === "/oidc/repositories") return operatorRemote(request, environment, (verified, auth) => oidc(verified, { ...environment, ...auth }, context));
    if (["/token", "/revoke"].includes(path)) return oidc(request, environment, context);
    if (path === "/capabilities" || path === "/runs" || path.startsWith("/runs/")) return operatorRemote(request, environment, forward);
    if (path === "/artifacts/runs") return operatorRemote(request, environment, async (verified, auth) =>
      startArtifactsRun(verified, auth.EFFECT_CI_API_TOKEN ?? environment.EFFECT_CI_API_TOKEN, environment, effectCIWorkflow(context)));
    return ci.fetch(request, environment, context);
  },
  async queue(batch: MessageBatch, environment: ArtifactsEnvironment, context: ExecutionContext) {
    await startArtifactsRuns(batch, environment, effectCIWorkflow(context));
  },
};

export const EffectCIWorkflow = GitHubCloudflare.workflowEntrypoint(
  (environment, parameters) => {
    const root =
      (environment as unknown as { EFFECT_CI_PROJECT_ROOT?: string }).EFFECT_CI_PROJECT_ROOT ?? ".";
    const targets = parameters.trigger === "remote"
      ? parameters.targets ?? (parameters.target ? [parameters.target] : []) : [];
    const project = projectSelection(parameters);
    const remote = parameters.trigger === "remote" ? parameters : undefined;
    return standaloneProgram(project?.root ?? root, targets, project?.workflow, remote?.verbose, remote?.force).workflow;
  },
  {
    remoteGitHubCheckout: true,
    remoteCheckout: (environment, parameters) => artifactsCheckout(environment as unknown as ArtifactsEnvironment, parameters),
    commandEnvironment,
    slackLayout: "status-thread",
    slackCommandOutput: "failed",
    container: standaloneContainerOptions,
  },
);
