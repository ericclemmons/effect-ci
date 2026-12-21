/**
 * The test process's environment, minus the CI provider's event (#842): on a GitHub Actions
 * pull_request run, GITHUB_EVENT_NAME=pull_request reached the `ci run` a test spawned, and a
 * `CI.on({ Push, … })` workflow then ran no steps for it. A spawned run is a plain local push.
 */
export const localRunEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GITHUB_") && !key.startsWith("EFFECT_CI_EVENT")))
