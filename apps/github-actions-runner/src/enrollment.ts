import type { Enrollment } from "./policy.ts";

// Host-owned policy, NOT webhook input. Set the IDs and the name of your own, then enable it;
// installation tokens are reduced to this one trusted private repository.
export const enrollment: Enrollment = {
  enabled: false,
  appId: 5089816,
  installationId: 0,
  repositoryId: 0,
  repository: "your-name/your-private-repository",
  runnerGroupId: 1,
  lifetimeSeconds: 900,
};
