import { defineConfig, defineContainer, exports, bindings } from "cf/config";
import { hostProfile } from "./host-profile.ts";

// cf/config does not yet expose Access resources. deploy.ts (standalone) and
// DEMO-HOST.md (demo) have the accompanying Access application commands.

const name = "effect-ci-github-cloudflare";

if (process.env.EFFECT_CI_OIDC_SCOPES) JSON.parse(process.env.EFFECT_CI_OIDC_SCOPES);

const workspace = defineContainer({
  name: "effect-ci-workspace",
  schedulingPolicy: "durable-object",
  images: {
    workspace: { dockerfile: "./Dockerfile" },
    ci: { dockerfile: "./Dockerfile.ci" },
    "trusted-demo": { dockerfile: "./Dockerfile.trusted-demo" },
    showcase: { dockerfile: "./Dockerfile.showcase" },
    repository: { dockerfile: "./Dockerfile.standalone" },
  },
});

const demo = defineConfig({
  worker: {
    name,
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-10-07",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true, headSamplingRate: 1, redactQueryString: true },
    exports: {
      TokenLease: exports.durableObject({ storage: "sqlite" }),
      OidcRepositories: exports.durableObject({ storage: "sqlite" }),
      StaticAssetSourceReader: exports.worker(),
      DemoCIWorkflow: exports.workflow({ name: "effect-ci-demo" }),
      ShowcaseCIWorkflow: exports.workflow({ name: "effect-ci-showcase" }),
      RepositoryCIWorkflow: exports.workflow({ name: "effect-ci-repository" }),
      TrustedDemoChecks: exports.durableObject({ storage: "sqlite" }),
      SmallChangeReviews: exports.durableObject({ storage: "sqlite" }),
      SmallChangeReviewWorkflow: exports.workflow({ name: "effect-ci-small-change-review" }),
      PublicIncidentRepairOperations: exports.durableObject({ storage: "sqlite" }),
      PublicIncidentDispatcher: exports.worker(),
      PublicPipelineReadiness: exports.worker(),
      PublicIncidentRepairWorkflow: exports.workflow({ name: "effect-ci-public-incident-repair" }),
      DemoCandidateRecoveryWorkflow: exports.workflow({ name: "effect-ci-demo-candidate-recovery" }),
      DemoRoutingDiagnosticWorkflow: exports.workflow({ name: "effect-ci-demo-routing-diagnostic" }),
      GitCheckoutOutbound: exports.worker(),
      CloudflareDeploymentOutbound: exports.worker(),
      HealthChartRenderer: exports.worker(),
      RepairVerifier: exports.worker(),
      RepairWriter: exports.worker(),
      IncidentRepairWriter: exports.worker(),
      OwnedIncidentRepairOperations: exports.durableObject({ storage: "sqlite" }),
      OwnedIncidentRepairWorkflow: exports.workflow({ name: "effect-ci-owned-incident-repair" }),
      OwnedRepairOperations: exports.durableObject({ storage: "sqlite" }),
      OwnedRepairProposalWorkflow: exports.workflow({ name: "effect-ci-owned-repair-proposal" }),
      OwnedRepairVerificationWorkflow: exports.workflow({
        name: "effect-ci-owned-repair-verification",
      }),
      PrivateSlackImages: exports.durableObject({ storage: "sqlite" }),
      PrivateSlackCards: exports.durableObject({ storage: "sqlite" }),
      HmdApprovals: exports.durableObject({ storage: "sqlite" }),
      HmdReviewWorkflow: exports.workflow({ name: "effect-ci-hmd-review" }),
      WorkspaceContainer: exports.durableObject({
        storage: "sqlite",
        container: workspace,
      }),
      EffectCIWorkflow: exports.workflow({
        name,
      }),
      ExampleCIWorkflow: exports.workflow({ name: "effect-ci-examples" }),
    },
    env: {
      VERSION_METADATA: bindings.versionMetadata(),
      GITHUB_ACTIONS_RUNNER: bindings.worker({ worker: "effect-ci-github-actions-runner" }),
      PUBLIC_ADMISSION: bindings.worker({ worker: "effect-ci-repair-events", exportName: "PublicIncidentAdmission" }),
      PUBLIC_PROPOSAL: bindings.worker({ worker: "effect-ci-repair-agent", exportName: "PublicProposalDriver" }),
      DEMO_SITE: bindings.worker({
        worker: "effect-ci-demo-site",
        exportName: "DemoSitePublisher",
      }),
      INCIDENT_EVIDENCE: bindings.worker({
        worker: "effect-ci-repair-agent",
        exportName: "IncidentProposalEvidence",
      }),
      REPAIR_EVIDENCE: bindings.worker({
        worker: "effect-ci-repair-agent",
        exportName: "RecordedProposalEvidence",
      }),
      RELEASE_MANAGER: bindings.worker({ worker: "effect-ci-release-manager" }),
      ANALYTICS_SQL: bindings.analyticsSql(),
    },
  },
  containers: [workspace],
});

const profile = hostProfile(process.env);
const standaloneWorkspace = profile.profile === "standalone" ? defineContainer({
  name: `${profile.name}-workspace`, schedulingPolicy: "durable-object",
  // A prebuilt image deploys without local Docker. Otherwise `cf deploy` builds
  // the workspace Dockerfile locally and pushes it to your account's registry.
  images: { workspace: profile.image ? { reference: profile.image } : { dockerfile: profile.dockerfile } },
}) : undefined;

// Artifacts-only self-host: one Worker, the run Workflow, a push dispatcher and
// the workspace container. Cloudflare Access protects the whole Worker.
export default profile.profile === "demo" ? demo : defineConfig({
  worker: {
    name: profile.name, entrypoint: "./src/standalone-worker.ts",
    compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true, headSamplingRate: 1, redactQueryString: true },
    exports: {
      GitCheckoutOutbound: exports.worker(),
      WorkspaceContainer: exports.durableObject({ storage: "sqlite", container: standaloneWorkspace! }),
      // Host-signed receipts for checks agents ran (POST /receipts); see check-receipts.ts.
      CheckReceipts: exports.durableObject({ storage: "sqlite" }),
      // Each run holds one container, so this also caps running containers.
      EffectCIWorkflow: exports.workflow({ name: profile.name, concurrency: { limit: profile.maxRuns } }),
      // Every push to a repository in the host's namespace starts this
      // dispatcher, which starts (at most once) the run for the pushed commit.
      ArtifactsPushWorkflow: exports.workflow({
        name: `${profile.name}-push`,
        events: [{ type: "cf.artifacts.repo.pushed", filter: { namespace: profile.artifactsNamespace } }],
      }),
    },
    env: {
      EFFECT_CI_PROJECT_ROOT: bindings.text(profile.root),
      EFFECT_CI_INSTANCE_TYPE: bindings.text(profile.instance),
      ARTIFACTS: bindings.artifacts({ namespace: profile.artifactsNamespace }),
      EFFECT_CI_ARTIFACTS_NAMESPACE: bindings.text(profile.artifactsNamespace),
    },
  },
  containers: [standaloneWorkspace!],
});
