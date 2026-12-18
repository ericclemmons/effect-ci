import * as CI from "@effect-ci/ci";
import { syntaxLocalCommand } from "@effect-ci/cloudflare/node-syntax-check";

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source;
  return yield* source.checkout();
});

const install = CI.step("install", function* () {
  const workspace = yield* checkout;
  return yield* workspace.exec("npm ci");
});

const script = (name: string) =>
  CI.step(name, function* () {
    const workspace = yield* install;
    yield* workspace.exec(`npm run ${name}`);
  }).pipe(CI.check);

export const lint = script("lint");
export const check = script("check");
export const typecheck = script("typecheck");

// Each goal owns its prerequisites. Callers request goals, not their setup order.
export const test = CI.step("test", function* () {
  const workspace = yield* install;
  yield* CI.all([lint, check, typecheck]);
  yield* workspace.exec("npm run test");
}).pipe(CI.check);

export const build = CI.step("build", function* () {
  const workspace = yield* install;
  yield* CI.all([lint, check, typecheck]);
  return yield* workspace.exec("npm run build");
});

/** Local deployment preview: consume the checked build, print its real byte
 * identities, and do not upload or claim an external deployment. */
export const deploy = CI.step("deploy preview", function* () {
  const [, workspace] = yield* CI.all([test, build]);
  return yield* workspace.exec("node .agents/ci/deploy.ts");
});

export const syntax = CI.step("syntax", function* () {
  const workspace = yield* checkout;
  yield* workspace.exec(syntaxLocalCommand);
}).pipe(CI.check);

export const verify = CI.step("verify build", function* () {
  const workspace = yield* build;
  return yield* workspace.exec("node .agents/ci/verify-build.ts");
});
