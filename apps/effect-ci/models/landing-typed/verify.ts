// Alchemy's own search: every sequence of two commands on the model, each event delivered twice and in other orders. About 90 s.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Verify from "@alchemy.run/domain/Verify";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { Landing } from "../../domain/landing-typed/landing.ts";
import { DeployWhatLandedLive } from "./model.ts";

class Outside extends Domain.Api("Outside", { model: Landing, commands: ["PushToMain", "FinishChecks"], views: [], streams: [], queries: [] }) {}
const source = new URL("../../domain/landing-typed/landing.ts", import.meta.url), story = Story.make(Landing, { layer: DeployWhatLandedLive });
const report = await Effect.runPromise(Verify.report(Landing, { apis: [Outside], source, story }).pipe(Effect.provide(NodeServices.layer)));
process.stdout.write(`${Verify.render(report)}\n`);
process.exitCode = Verify.verified(report) ? 0 : 1;
