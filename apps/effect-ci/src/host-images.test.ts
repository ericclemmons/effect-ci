import assert from "node:assert/strict";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal"
import { githubDeploy, inRequiredImage, type ImageHost, type ImageSteps } from "./host-images.ts";

const dockerfile = "FROM node:24\nCOPY --from=oven/bun:1.3.5 /usr/local/bin/bun /usr/local/bin/bun\n";
const image = CIInternal.imageName(dockerfile);
const required = new CIInternal.ImageRequiredError(".cloudflare/ci/Dockerfile", image, "default", new TextEncoder().encode(dockerfile));

/** A Workflow step that records what the run did, in order. */
const steps = (log: Array<string>): ImageSteps => ({
  do: async (name, callback) => { log.push(name); return callback(); },
  sleep: async name => { log.push(name); },
});

/** The project's workflow: asks for its image until it runs in it. */
const project = (log: Array<string>) => async (event: { payload: { image?: string } }, rerun: string | undefined) => {
  log.push(`run ${rerun ?? "default"}`);
  if (event.payload.image !== image) throw new Error(`project workflow failed:\n${required.message}`);
  return "passed";
};

test("a run whose Dockerfile changed builds its image on the host, then runs in it", async () => {
  const log: Array<string> = [];
  const requested = new Map<string, string>();
  let deploys = 0, checks = 0;
  const host: ImageHost = {
    current: parameters => (parameters as { image?: string }).image,
    // The host deploy finishes during the second wait.
    available: async name => name === image && deploys > 0 && ++checks >= 2,
    request: async (name, content) => { const first = !requested.has(name); requested.set(name, content); return first; },
    deploy: async () => { deploys++; },
    interval: "1 second",
  };
  assert.equal(await inRequiredImage(host, { payload: {} }, steps(log), project(log)), "passed");
  assert.equal(requested.get(image), dockerfile);
  assert.equal(deploys, 1);
  assert.deepEqual(log, ["run default", `${image}: available`, `${image}: request`, `${image}: deploy`,
    `${image}: wait 1`, `${image}: available 1`, `${image}: wait 2`, `${image}: available 2`, `run ${image}`]);

  // The next run (another PR with the same Dockerfile) finds it built: no deploy.
  const again: Array<string> = [];
  assert.equal(await inRequiredImage(host, { payload: {} }, steps(again), project(again)), "passed");
  assert.deepEqual(again, ["run default", `${image}: available`, `run ${image}`]);
  assert.equal(deploys, 1);
});

test("without an on-demand deploy the host records the image and says how to build it", async () => {
  const requested: Array<string> = [];
  const host: ImageHost = { current: () => undefined, available: async () => false,
    request: async name => { requested.push(name); return true; }, deploy: undefined };
  await assert.rejects(inRequiredImage(host, { payload: {} }, steps([]), project([])),
    /runs in an image built from \.cloudflare\/ci\/Dockerfile \(image-[0-9a-f]{12}\), which this host has not built\. .*EFFECT_CI_IMAGE_DEPLOY_REPOSITORY/);
});

test("a deploy that never builds the image fails the run after the last check", async () => {
  const host: ImageHost = { current: () => undefined, available: async () => false, request: async () => true,
    deploy: async () => {}, checks: 3 };
  await assert.rejects(inRequiredImage(host, { payload: {} }, steps([]), project([])), /did not build image-[0-9a-f]{12}/);
});

test("the on-demand deploy dispatches the host's GitHub workflow for its stage", async () => {
  const calls: Array<[string, RequestInit]> = [];
  await githubDeploy({ repository: "acme/ci", token: "t", stage: "effect-ci-bench",
    fetch: (async (url: string, init: RequestInit) => { calls.push([url, init]); return new Response(null, { status: 204 }); }) as typeof fetch })();
  assert.equal(calls[0]![0], "https://api.github.com/repos/acme/ci/actions/workflows/host.yml/dispatches");
  assert.deepEqual(JSON.parse(String(calls[0]![1].body)), { ref: "main", inputs: { stage: "effect-ci-bench" } });
});
