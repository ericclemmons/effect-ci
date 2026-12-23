import assert from "node:assert/strict";
import test from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import {
  buildCommand, builtImageRef, deleteImages, ImageAsked, inRequiredImage, prepareImage, pushCommand, pushedImage, registry, requiredImage,
  staleImages, type ImageBuilder, type ImageHost, type ImageSteps,
} from "./host-images.ts";

const dockerfile = "FROM node:24\nCOPY --from=oven/bun:1.3.5 /usr/local/bin/bun /usr/local/bin/bun\n";
const image = CIInternal.imageName(dockerfile);
const required = new CIInternal.ImageRequiredError(".agents/ci/Dockerfile", image, "default");
const account = "0db135ec469e2f216fcea26426f29755";
const digest = `sha256:${"a".repeat(64)}`;
const built = `registry.cloudflare.com/${account}/effect-ci-bench-ci-images@${digest}`;

/** A Workflow step that records what the run did, in order. */
const steps = (log: Array<string>): ImageSteps => ({ do: async (name, callback) => { log.push(name); return callback(); } });

/** The project's workflow: asks for its image until it runs in it. */
const project = (log: Array<string>) => async (event: { payload: { image?: string; imageRef?: string } }, rerun: string | undefined) => {
  log.push(`run ${rerun ?? "default"}${event.payload.imageRef ? ` from ${event.payload.imageRef}` : ""}`);
  if (event.payload.image !== image) throw new ImageAsked({ message: required.message, checked: [], replaced: {} });
  return "passed";
};

/** No dependency image: the run starts from its CI.image. */
const none = async () => ({});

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
    resolve: async ({ path }) => { const name = `built from ${path}`, ref = images.get(name); return { name, ...(ref ? { ref } : {}) }; }, builder: builder(log, images) };
  assert.equal(await inRequiredImage(host, { payload: {} }, steps(log), "examples/customize-container", project(log), none), "passed");
  assert.deepEqual(log, ["run default", `${image}: available`,
    `build ${image} from examples/customize-container/.agents/ci/Dockerfile`, `push ${image}`,
    `${image}: prepare`, `${image}: clean up images`, `run ${image} from ${built}`]);

  // The next run (another commit with the same Dockerfile) finds it built: no build.
  const again: Array<string> = [];
  assert.equal(await inRequiredImage(host, { payload: {} }, steps(again), "examples/customize-container", project(again), none), "passed");
  assert.deepEqual(again, ["run default", `${image}: available`, `run ${image} from ${built}`]);
});

test("a run in its CI.image starts from its dependencies on top of that image, and keeps the image itself to fall back to", async () => {
  const baked = built.replace(/a{64}$/, "b".repeat(64));
  const host: ImageHost = { current: () => undefined, resolve: async () => ({ name: "own", ref: built }), builder: undefined };
  const payloads: unknown[] = [], asked: unknown[] = [];
  await inRequiredImage(host, { payload: {} as Record<string, unknown> }, steps([]), ".", async event => {
    payloads.push(event.payload);
    if (!event.payload.image) throw new ImageAsked({ message: required.message, checked: ["test"], replaced: {} });
  }, async needed => { asked.push(needed); return { key: "k", imageRef: baked }; });
  assert.deepEqual(asked, [{ image, path: ".agents/ci/Dockerfile", name: "own" }]);
  assert.deepEqual(payloads[1], { image, checked: ["test"], imageName: "own", imagePath: ".agents/ci/Dockerfile", imageRef: baked, dependencies: { key: "k", imageRef: baked, fallback: built } });
});

test("a failed build fails the run and prints the command that retries it", async () => {
  const host: ImageHost = { current: () => undefined, resolve: async () => ({ name: "own" }),
    builder: builder([], new Map(), "Command failed: docker build … (exit 1)") };
  await assert.rejects(inRequiredImage(host, { payload: {} }, steps([]), ".", project([]), none), (error: Error) => {
    assert.match(error.message, new RegExp(`^Building ${image} from \\.agents/ci/Dockerfile failed: Command failed: docker build`));
    assert.match(error.message, /\nRetry: effect-ci push$/);
    return true;
  });
});

test("a host that cannot build says what the run needs and what to do", async () => {
  const host: ImageHost = { current: () => undefined, resolve: async () => ({ name: "own" }), builder: undefined };
  await assert.rejects(inRequiredImage(host, { payload: {} }, steps([]), ".", project([]), none),
    new RegExp(`^Error: This run needs image ${image} built from \\.agents/ci/Dockerfile, which the host doesn't have\\. ` +
      "To build it in the run, rerun `ci setup --deploy-from-main` to give the host its token issuer, then retry: `effect-ci push`"));
});

test("the Dockerfile path stays a plain path inside the checkout", () => {
  const message = (path: string) => `CI_IMAGE_REQUIRED: this workflow runs in the host's "${image}" image (${path}), not "default"`;
  assert.deepEqual(requiredImage(message(".agents/ci/Dockerfile"), "app"), { image, path: "app/.agents/ci/Dockerfile" });
  // CLIs up to 0.1.29 name it as a file URL.
  assert.deepEqual(requiredImage(message("file:///workspace/repository/app/.agents/ci/Dockerfile")),
    { image, path: "app/.agents/ci/Dockerfile" });
  for (const path of ["../../etc/passwd", "file:///etc/passwd", "a'; rm -rf /; '", "a b/Dockerfile", "https://x.test/Dockerfile"])
    assert.equal(requiredImage(message(path)), undefined, path);
  assert.equal(requiredImage("something else"), undefined);
});

test("a failed run never starts again in an image because of what it printed", async () => {
  const host: ImageHost = { current: () => undefined, resolve: async () => ({ name: "own", ref: built }), builder: undefined };
  const failure = new Error(`Command failed: pnpm test\n${required.message}\nCI_IMAGE_CHECKED: ["test"]`);
  let runs = 0;
  await assert.rejects(inRequiredImage(host, { payload: {} }, steps([]), ".", async () => { runs++; throw failure; }, none), failure);
  assert.equal(runs, 1);
});

test("the build gets no credentials; only the push step logs in, with its own config", () => {
  assert.equal(buildCommand({ image, path: "app/.agents/ci/Dockerfile" }).split("\n")[0],
    `docker build --platform linux/amd64 --file 'app/.agents/ci/Dockerfile' --tag effect-ci/${image} 'app/.agents/ci' || exit $?`);
  assert.doesNotMatch(buildCommand({ image, path: "Dockerfile" }), /REGISTRY|TOKEN|PASSWORD/);
  assert.match(pushCommand(image, "image-tag"), /DOCKER_CONFIG="\$\(mktemp -d\)"[\s\S]*--password-stdin[\s\S]*docker push "\$EFFECT_CI_REGISTRY_REPOSITORY:image-tag"/);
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

test("the registry calls: digest of the pushed tag, preparation until ready", async () => {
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
  const waits: number[] = [];
  assert.equal(await prepareImage(target, built, "token", { fetch: fetcher, wait: async ms => { waits.push(ms); } }), built);
  assert.deepEqual(waits, [2_000]);
  assert.deepEqual(calls, [
    `HEAD https://registry.cloudflare.com/v2/<account>/effect-ci-bench-ci-images/manifests/${image}`,
    "POST https://api.cloudflare.com/client/v4/accounts/<account>/containers/image-preparations",
    "POST https://api.cloudflare.com/client/v4/accounts/<account>/containers/image-preparations",
  ]);
  const never = (async () => Response.json({ success: true, result: { status: "pending" } })) as typeof fetch;
  let waited = 0;
  await assert.rejects(prepareImage(target, built, "token", { fetch: never, minutes: 12, wait: async ms => { waited += ms; } }), /not ready to start after 12 minutes/);
  assert.equal(waited, 12 * 60_000);
});

test("teardown finds exactly a host's registry repositories, never a longer-named host's", async () => {
  const { hostImageRepositories } = await import("./host-images.ts");
  const a = "0db135ec469e2f216fcea26426f29755";
  const catalog = [
    `${a}/effectci-image-69df1e9b9a2e-effect-ci-uis2ipsosxc4kxpbej6u3lebeo`, `${a}/effectci-image-69df1e9b9a2e-effect-ci-r6hhimsasp6dsoz6`,
    `${a}/effectci-image-69df1e9b9a2e-effect-ci-checks-t7wweymtov3phady`, `${a}/effect-ci-ci-images`, `${a}/effect-ci-checks-ci-images`,
    `${a}/effectci-workspace-effect-ci-bench-docker-r57oqt52wrfz6dfv`, `${a}/effectci-docker-effect-ci-bench-docker-e6dgff7ranmgmip3`,
    `${a}/effect-replay-bench-ci-images`, `ffffffffffffffffffffffffffffffff/effect-ci-ci-images`, `${a}/cloudflare-build/4e087c916fe7/effect-ci-workspace-ci`,
  ];
  assert.deepEqual(hostImageRepositories(a, "effect-ci", catalog), [catalog[0], catalog[1], catalog[3]]);
  assert.deepEqual(hostImageRepositories(a, "effect-ci-checks", catalog), [catalog[2], catalog[4]]);
  assert.deepEqual(hostImageRepositories(a, "effect-ci-bench-docker", catalog), [catalog[5], catalog[6]]);
  assert.deepEqual(hostImageRepositories(a, "effect-ci-bench", catalog), []);
});

test("an image is deleted by its tag: the registry answers a delete by digest and keeps the image", async () => {
  const { deleteRepositoryImages, registryCatalog } = await import("./host-images.ts");
  const [one, two] = ["a", "b"].map(x => `sha256:${x.repeat(64)}`), images = new Map([["one", one], ["also-one", one], ["two", two]]);
  const fetcher = (async (url: string, init?: RequestInit) => {
    if (url.includes("tags/list")) return Response.json({ tags: [...images.keys()] });
    if (url.includes("_catalog?n=1000")) return Response.json({ repositories: ["a/x"] }, { headers: { link: '</v2/_catalog?last=x&n=1000>; rel="next"' } });
    if (url.includes("_catalog?last")) return Response.json({ repositories: ["a/y"] });
    const tag = url.split("/").pop()!;
    if (init?.method === "HEAD") return new Response(null, { headers: { "docker-content-digest": images.get(tag)! } });
    images.delete(tag);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const credential = { username: "u", password: "p" };
  await deleteImages({ host: "registry.cloudflare.com", accountId: "a", repository: "a/x" }, ["one"], async () => true, credential, fetcher);
  assert.deepEqual([...images.keys()], ["also-one", "two"]);
  assert.equal(await deleteRepositoryImages("a/x", credential, fetcher), 2);
  assert.equal(images.size, 0);
  assert.deepEqual(await registryCatalog(credential, fetcher), ["a/x", "a/y"]);
});
