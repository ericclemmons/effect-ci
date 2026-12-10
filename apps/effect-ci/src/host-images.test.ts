import assert from "node:assert/strict";
import test from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import {
  buildCommand, builtImageRef, deleteImage, inRequiredImage, prepareImage, pushCommand, pushedImage, registry, requiredImage,
  staleImages, type ImageBuilder, type ImageHost, type ImageSteps,
} from "./host-images.ts";

const dockerfile = "FROM node:24\nCOPY --from=oven/bun:1.3.5 /usr/local/bin/bun /usr/local/bin/bun\n";
const image = CIInternal.imageName(dockerfile);
const required = new CIInternal.ImageRequiredError(".cloudflare/ci/Dockerfile", image, "default");
const account = "0db135ec469e2f216fcea26426f29755";
const digest = `sha256:${"a".repeat(64)}`;
const built = `registry.cloudflare.com/${account}/effect-ci-bench-ci-images@${digest}`;

/** A Workflow step that records what the run did, in order. */
const steps = (log: Array<string>): ImageSteps => ({ do: async (name, callback) => { log.push(name); return callback(); } });

/** The project's workflow: asks for its image until it runs in it. */
const project = (log: Array<string>) => async (event: { payload: { image?: string; imageRef?: string } }, rerun: string | undefined) => {
  log.push(`run ${rerun ?? "default"}${event.payload.imageRef ? ` from ${event.payload.imageRef}` : ""}`);
  if (event.payload.image !== image) throw new Error(`project workflow failed:\n${required.message}`);
  return "passed";
};

const builder = (log: Array<string>, images: Map<string, string>, fail?: string): ImageBuilder => ({
  build: async ({ image, path }) => {
    log.push(`build ${image} from ${path}`, `push ${image}`);
    if (fail) throw new Error(fail);
  },
  publish: async name => { images.set(name, built); return built; },
  prune: async () => [],
});

test("a run whose Dockerfile changed builds its image in the run, then runs in it", async () => {
  const log: Array<string> = [];
  const images = new Map<string, string>();
  const host: ImageHost = { current: parameters => (parameters as { image?: string }).image,
    resolve: async name => images.get(name), builder: builder(log, images) };
  assert.equal(await inRequiredImage(host, { payload: {} }, steps(log), "examples/customize-container", project(log)), "passed");
  assert.deepEqual(log, ["run default", `${image}: available`,
    `build ${image} from examples/customize-container/.cloudflare/ci/Dockerfile`, `push ${image}`,
    `${image}: prepare`, `${image}: clean up images`, `run ${image} from ${built}`]);

  // The next run (another commit with the same Dockerfile) finds it built: no build.
  const again: Array<string> = [];
  assert.equal(await inRequiredImage(host, { payload: {} }, steps(again), "examples/customize-container", project(again)), "passed");
  assert.deepEqual(again, ["run default", `${image}: available`, `run ${image} from ${built}`]);
});

test("a failed build fails the run and prints the command that retries it", async () => {
  const host: ImageHost = { current: () => undefined, resolve: async () => undefined,
    builder: builder([], new Map(), "Command failed: docker build … (exit 1)") };
  await assert.rejects(inRequiredImage(host, { payload: {} }, steps([]), ".", project([])), (error: Error) => {
    assert.match(error.message, new RegExp(`^Building ${image} from \\.cloudflare/ci/Dockerfile failed: Command failed: docker build`));
    assert.match(error.message, /\nRetry: effect-ci push$/);
    return true;
  });
});

test("a host that cannot build says what the run needs and what to do", async () => {
  const host: ImageHost = { current: () => undefined, resolve: async () => undefined, builder: undefined };
  await assert.rejects(inRequiredImage(host, { payload: {} }, steps([]), ".", project([])),
    new RegExp(`^Error: This run needs image ${image} built from \\.cloudflare/ci/Dockerfile, which the host doesn't have\\. ` +
      "To build it in the run, turn on deploy credentials \\(`pnpx effect-ci@latest setup --deploy-credentials`\\), then retry: `effect-ci push`"));
});

test("the Dockerfile path stays a plain path inside the checkout", () => {
  const message = (path: string) => `CI_IMAGE_REQUIRED: this workflow runs in the host's "${image}" image (${path}), not "default"`;
  assert.deepEqual(requiredImage(message(".cloudflare/ci/Dockerfile"), "app"), { image, path: "app/.cloudflare/ci/Dockerfile" });
  // CLIs up to 0.1.29 name it as a file URL.
  assert.deepEqual(requiredImage(message("file:///workspace/repository/app/.cloudflare/ci/Dockerfile")),
    { image, path: "app/.cloudflare/ci/Dockerfile" });
  for (const path of ["../../etc/passwd", "file:///etc/passwd", "a'; rm -rf /; '", "a b/Dockerfile", "https://x.test/Dockerfile"])
    assert.equal(requiredImage(message(path)), undefined, path);
  assert.equal(requiredImage(new Error("something else")), undefined);
});

test("the build gets no credentials; only the push step logs in, with its own config", () => {
  assert.equal(buildCommand({ image, path: "app/.cloudflare/ci/Dockerfile" }),
    `docker build --platform linux/amd64 --file 'app/.cloudflare/ci/Dockerfile' --tag effect-ci/${image} 'app/.cloudflare/ci'`);
  assert.doesNotMatch(buildCommand({ image, path: "Dockerfile" }), /REGISTRY|TOKEN|PASSWORD/);
  assert.match(pushCommand(image), /DOCKER_CONFIG="\$\(mktemp -d\)"[\s\S]*--password-stdin[\s\S]*docker push "\$EFFECT_CI_REGISTRY_REPOSITORY:image-/);
});

test("only digests in this account's registry can be started from run parameters", () => {
  assert.equal(builtImageRef(built, account), built);
  assert.equal(builtImageRef(`registry.cloudflare.com/${"b".repeat(32)}/x@${digest}`, account), undefined);
  assert.equal(builtImageRef(`docker.io/library/alpine@${digest}`, account), undefined);
  assert.equal(builtImageRef(`registry.cloudflare.com/${account}/x:latest`, account), undefined);
});

test("images no run used in 14 days are pruned, never the one being built", () => {
  const now = Date.UTC(2026, 11, 10), day = 86_400_000;
  const images = [{ name: "image-000000000001", ref: built, usedAt: now - 15 * day },
    { name: "image-000000000002", ref: built, usedAt: now - 13 * day }, { name: image, ref: built, usedAt: now - 30 * day }];
  assert.deepEqual(staleImages(images, image, now).map(entry => entry.name), ["image-000000000001"]);
});

test("the registry calls: digest of the pushed tag, preparation until ready, delete by digest", async () => {
  const target = registry(account, "effect-ci-bench");
  assert.equal(target.repository, `${account}/effect-ci-bench-ci-images`);
  const calls: Array<string> = [];
  let preparations = 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.replace(account, "<account>")}`);
    if (url.endsWith("/image-preparations"))
      return Response.json({ success: true, result: { status: ++preparations < 2 ? "pending" : "ready" } });
    if (init.method === "HEAD") return new Response(null, { headers: { "docker-content-digest": digest } });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const credential = { username: "u", password: "p" };
  assert.equal(await pushedImage(target, image, credential, fetcher), built);
  assert.equal(await prepareImage(target, built, "token", { fetch: fetcher, wait: async () => {} }), built);
  await deleteImage(built, credential, fetcher);
  assert.deepEqual(calls, [
    `HEAD https://registry.cloudflare.com/v2/<account>/effect-ci-bench-ci-images/manifests/${image}`,
    "POST https://api.cloudflare.com/client/v4/accounts/<account>/containers/image-preparations",
    "POST https://api.cloudflare.com/client/v4/accounts/<account>/containers/image-preparations",
    `DELETE https://registry.cloudflare.com/v2/<account>/effect-ci-bench-ci-images/manifests/${digest}`,
  ]);
});
