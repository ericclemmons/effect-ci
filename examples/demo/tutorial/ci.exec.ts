import * as CI from "effect-ci";

const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source;
  return () => source.checkout();
});

const install = CI.action("install", function* () {
  const workspace = yield* checkout();
  return () => workspace.exec("pnpm install --frozen-lockfile", { cache: false });
});

export const build = CI.action("build", function* () {
  const workspace = yield* install();
  return () => workspace.exec("pnpm exec tsc -b && pnpm exec vp build");
});

export default CI.workflow("walkthrough", function* () {
  return yield* build();
});
