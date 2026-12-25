// Alchemy walks the model through every state that two changes can reach, and holds each rule there.
import * as Verify from "@alchemy.run/domain/Verify";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { Model, ModelApi } from "./machine.ts";

/** The rules that don't hold, or that were never reached. */
export const held = async (): Promise<ReadonlyArray<string>> => {
  const options = { apis: [ModelApi], source: new URL("./machine.ts", import.meta.url), limit: 200_000,
    values: { branch: ["main"], change: ["a", "b"], commit: ["a on nothing", "b on nothing", "a on b on nothing", "b on a on nothing"] } };
  const exit: any = await Effect.runPromiseExit(Verify.model(Model, options as never).pipe(Effect.provide(NodeServices.layer)) as never);
  const failure = exit._tag === "Failure" ? exit.cause.reasons?.[0]?.error : undefined, report = exit.value ?? failure?.report;
  if (!report) return [String(exit.cause)];
  return report.rules.filter(({ standing }: { standing: string }) => !["proved", "checked", "reached"].includes(standing)).map(({ name, standing }: { name: string; standing: string }) => `${name}: ${standing}`);
};
