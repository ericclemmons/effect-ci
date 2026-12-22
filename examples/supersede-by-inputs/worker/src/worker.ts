// This example on Cloudflare: one Workflow run per pushed commit, each check in its own
// Container, and one BranchCoordinator per branch that hands a new commit to the run in flight.
import * as Cloudflare from "@effect-ci/cloudflare"
import workflow from "../../.agents/ci.ts"
import { schedule } from "../schedule.ts"

export { BranchCoordinator, GitCheckoutOutbound, WorkspaceContainer } from "@effect-ci/cloudflare"

interface Environment {
  readonly ARTIFACTS: Artifacts
  /** The Artifacts repository cloudflare-proof.ts pushes to. */
  readonly REPOSITORY: string
}

/** The managed image, plus Node, Git and effect-ci's Linux tracer (from the effect-ci npm package).
 * CHECK_SECONDS keeps each check running long enough to push a second commit. */
const container: Cloudflare.WorkspaceContainerOptions = {
  image: "cloudflare/debian-trixie",
  instance: "standard-1",
  setupCommand: [
    "set -eu",
    "apt-get update -qq",
    "DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends ca-certificates curl git nodejs >/dev/null",
    "curl -fsSL https://registry.npmjs.org/effect-ci/-/effect-ci-0.1.37.tgz | tar -xz -C /tmp package/trace/linux-x64/effect-ci-trace",
    "install -m 755 /tmp/package/trace/linux-x64/effect-ci-trace /usr/local/bin/effect-ci-trace",
    "echo 'export CHECK_SECONDS=90' > /etc/profile.d/check-seconds.sh",
    "mkdir -p /workspace",
  ].join("\n"),
}

export const SupersedeWorkflow = Cloudflare.workflowEntrypoint<unknown, Environment & Cloudflare.WorkflowEnvironment>(workflow, {
  scheduled: {
    schedule,
    source: async environment => {
      using repo = await environment.ARTIFACTS.get(environment.REPOSITORY)
      const { remote, defaultBranch } = await repo.info()
      if (!defaultBranch) {
        throw new Error("No default branch for nightly checks")
      }
      const [head] = await repo.log({ ref: defaultBranch, limit: 1 })
      if (!head) {
        throw new Error(`No commit on ${defaultBranch}`)
      }
      return { repository: remote, revision: head.hash, ref: `refs/heads/${defaultBranch}` }
    },
  },
  cache: false,
  container,
  // A short-lived read token reaches only the runner's Git proxy, never the workspace.
  checkout: environment => async checkout => {
    using repo = await environment.ARTIFACTS.get(environment.REPOSITORY)
    const token = await repo.createToken("read", 600)
    try { await checkout(token.plaintext) } finally { await repo.revokeToken(token.plaintext).catch(() => false) }
  },
  // The run's branch is its event's ref. main is the protected default branch.
  supersede: (environment, { exports, parameters }) => Cloudflare.branchSupersede({
    namespace: (exports as { readonly BranchCoordinator: DurableObjectNamespace }).BranchCoordinator,
    repository: parameters.repository,
    ref: parameters.event?.ref,
    defaultBranch: "main",
    // What a check runs in besides its checkout: change it with the image.
    environment: "image-1",
    changes: Cloudflare.artifactsChanges(environment.ARTIFACTS, environment.REPOSITORY),
  }),
})

export default {
  /** GET /timeline?repository=<remote>&branch=<name>: what the branch's coordinator decided, in order. */
  async fetch(request: Request, _environment: Environment, context: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const [repository, branch] = [url.searchParams.get("repository"), url.searchParams.get("branch")]
    if (url.pathname !== "/timeline" || !repository || !branch) return new Response("effect-ci supersede-by-inputs proof", { status: url.pathname === "/" ? 200 : 404 })
    const namespace = (context.exports as unknown as { readonly BranchCoordinator: DurableObjectNamespace }).BranchCoordinator
    return Response.json(await Cloudflare.branchCoordinator(namespace, repository, branch).timeline())
  },
}
