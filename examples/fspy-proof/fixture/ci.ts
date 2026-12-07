import * as CI from "effect-ci";
const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source;
  return () => source.checkout();
});
const lint = CI.action("lint", function* () {
  const workspace = yield* checkout();
  return () => workspace.exec("npm run lint");
});
export const build = CI.action("build", function* () {
  const workspace = yield* lint();
  return () => workspace.exec("npm run build");
});
export default CI.workflow("fixture", function* () { return yield* build(); });
