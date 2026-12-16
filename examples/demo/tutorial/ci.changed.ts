import * as CI from "effect-ci";

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;

  return yield* workspace.exec("pnpm build");
});

export const deploy = CI.step("deploy", function* () {
  const workspace = yield* build;

  // The commands after this line get process.env.CLOUDFLARE_API_TOKEN.
  yield* CI.secret("CLOUDFLARE_API_TOKEN");
  yield* workspace.exec("cf deploy --prebuilt");
});

export default CI.workflow("walkthrough", function* ({ event }) {
  const source = yield* CI.Source;
  const appChanged = yield* source.changed(["src/**", "worker/**", "index.html", "package.json"]);

  if (appChanged) {
    const workspace = yield* build;
    const outputChanged = yield* workspace.changed(".cloudflare/output/**");

    if (outputChanged && event.ref === "refs/heads/main") {
      yield* deploy;
    }
  }
});
