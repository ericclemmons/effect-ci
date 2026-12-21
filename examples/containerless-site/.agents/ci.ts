import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import type { Files, Site } from "../src/site.ts";
export class SiteHost extends Context.Service<
  SiteHost,
  {
    checkout: Effect.Effect<Files, Error>;
    build: (source: Files) => Effect.Effect<Files, Error>;
    publish: (source: Files, assets: Files) => Effect.Effect<Site, Error>;
    verify: (site: Site) => Effect.Effect<string, Error>;
  }
>()("containerless-site/SiteHost") {}
const checkout = CI.step<Files>("checkout from GitHub", SiteHost.use((host) => host.checkout).pipe(
  CI.whenPlanning(() => ({})),
));
const build = CI.step<Files>("build in Dynamic Worker", function* () {
  const source = yield* checkout;
  return yield* SiteHost.use((host) => host.build(source)).pipe(CI.whenPlanning(() => ({})));
});
const publish = CI.step<Site>("publish immutable site", function* () {
  const source = yield* checkout;
  const assets = yield* build;
  return yield* SiteHost.use((host) => host.publish(source, assets)).pipe(
    CI.whenPlanning(() => ({ revision: "", sourceDigest: "", assetDigest: "", assets: {} })),
  );
});
const verify = CI.step<string>("verify served site", function* () {
  const site = yield* publish;
  return yield* SiteHost.use((host) => host.verify(site)).pipe(CI.whenPlanning(() => ""));
});
export default CI.on(["Push", "MergeQueue"], verify);
