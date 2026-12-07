// Prototype proof: fspy tracing inside a Cloudflare Container. Not a recipe.
import * as CI from "effect-ci";

const toolchain = [
  "set -e",
  "echo \"$(uname -sm) $(uname -r) uid=$(id -u)\"",
  "if ! command -v cc >/dev/null; then SUDO=; [ \"$(id -u)\" = 0 ] || SUDO=sudo; $SUDO apt-get update -qq && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential curl ca-certificates git >/dev/null; fi",
  "export CARGO_HOME=/tmp/cargo RUSTUP_HOME=/tmp/rustup CARGO_TARGET_DIR=/tmp/trace-target",
  "[ -x $CARGO_HOME/bin/cargo ] || curl -fsSL https://sh.rustup.rs | sh -s -- -y -q --no-modify-path --default-toolchain none",
  "cd ../../packages/trace && time $CARGO_HOME/bin/cargo build -q --release",
  "cp $CARGO_TARGET_DIR/release/effect-ci-trace /tmp/effect-ci-trace",
].join("\n");

const trace = [
  "set -e",
  "/tmp/effect-ci-trace /tmp/raw.json node -e 'require(\"fs\").readFileSync(\"fixture/package.json\")'",
  "node -e 'const t=require(\"/tmp/raw.json\"); console.log(\"raw trace: incomplete=\" + t.incomplete + \" reads=\" + t.reads.length + \" sawPackageJson=\" + t.reads.some(p => p.endsWith(\"fixture/package.json\")))'",
  "/tmp/effect-ci-trace /tmp/outer.json /tmp/effect-ci-trace /tmp/inner.json cat fixture/package.json >/dev/null",
  "node -e 'const o=require(\"/tmp/outer.json\"), i=require(\"/tmp/inner.json\"); console.log(\"nested: outer incomplete=\" + o.incomplete + \", inner reads=\" + i.reads.length)'",
].join("\n");

const cli = [
  "set -e",
  "cd ../.. && pnpm install --frozen-lockfile --silent >/dev/null && cd examples/fspy-proof/fixture",
  "npm ci --silent && git config --global --add safe.directory '*'",
  "export EFFECT_CI_TRACE=/tmp/effect-ci-trace",
  "R() { node ../../../packages/cli/src/effect-ci.ts run ci.ts --format=text -v 2>&1 | grep -E 'cache (hit|miss)|not cached|rror'; }",
  "echo '== run 1'; R; echo '== run 2'; R",
  "echo '// edit' >> src/message.js; echo '== after edit'; R",
  "git checkout -- src/message.js; rm -rf dist; echo '== dist deleted'; R; cat dist/out.txt",
].join("\n");

const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source;
  return () => source.checkout();
});
const build = CI.action("build trace binary", function* () {
  const workspace = yield* checkout();
  return () => workspace.exec(toolchain, { cache: false });
});
const raw = CI.action("trace with fspy", function* () {
  const workspace = yield* build();
  return () => workspace.exec(trace, { cache: false });
});
export const proof = CI.action("branch CLI with tracing", function* () {
  const workspace = yield* raw();
  return () => workspace.exec(cli, { cache: false });
});

export default CI.workflow("fspy-proof", function* () {
  return yield* proof();
});
