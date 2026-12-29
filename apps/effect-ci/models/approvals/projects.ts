// The ci.ts of the projects in ../../domain/approvals/scenes.ts.
import * as CI from "@effect-ci/ci";
import type { Scene } from "../../domain/approvals/scenes.ts";

/** A command that puts `what` online, made of `files`, and says so in `log`. */
const shipping = (log: string) => (what: string, ...files: ReadonlyArray<string>) => `${files.map(file => `: < ${file}; `).join("")}echo '${what}:${files.join(" ")}' >> '${log}'`;
const exec = function* (command: string, options = {}): any { yield* (yield* CI.workspace).exec(command, options); };

export type Asks = Pick<Scene, "asks" | "preview">;
/** Each step asks its questions after the step before it. */
export const asking = ({ asks, preview }: Asks) => (log: string): Record<string, unknown> => {
  const ships = shipping(log), steps: Record<string, any> = {}, names = [...new Set(asks.map(([step]) => step))];
  if (preview) steps.preview = CI.step("preview", () => exec(ships("the preview"))).pipe(CI.rollback(CI.step("undo the preview", () => exec(ships("undo the preview")))));
  for (const name of names) {
    const [earlier] = Object.values(steps).slice(-1);
    steps[name] = CI.step(name, function* (): any {
      if (earlier) yield* earlier;
      for (const [step, title] of asks) if (step === name) yield* CI.approval({ title });
      if (name === names.at(-1)) yield* exec(ships("the app"));
    });
  }
  return { ...steps, default: CI.workflow("ci", () => steps[names.at(-1)!]) };
};

export interface Ships { readonly title: string; readonly asks: "before the deploy" | "in the deploy"; readonly untraced: boolean; readonly always: boolean; readonly fails: boolean }
/** Only main ships, and a schedule. */
export const deploying = ({ title, asks, untraced, always, fails }: Ships) => (log: string): Record<string, unknown> => {
  const ships = shipping(log), ask = CI.approval({ title });
  const build = CI.step("build", () => exec(ships("the build", "build.txt")));
  const deploy: any = (always ? CI.always : (step: unknown) => step)(CI.step("deploy", function* (): any {
    for (const name of ["TOKEN", "CLOUDFLARE_API_TOKEN"]) yield* CI.env(name).pipe(CI.optional);
    if (asks === "in the deploy") { yield* build; yield* ask; }
    const limits = String(yield* (yield* CI.workspace).readFile("limits.txt")).trim();
    yield* exec(`${ships(`the app, ${limits} at most`, "app.txt", "limits.txt")}; [ ! -e ignored.txt ] || cat ignored.txt; ${fails ? "exit 1" : "true"}`, untraced ? { trace: false } : {});
  }) as never);
  const smoke = CI.step("smoke", () => exec(ships("the smoke test", "smoke.txt")));
  const body = function* (main: boolean): any { if (asks === "before the deploy") yield* ask; if (main) { yield* deploy; yield* smoke; } };
  return { build, deploy, smoke, default: CI.on({ Push: ({ branch }: { readonly branch: string }) => body(branch === "main"), Schedule: () => body(true), MergeQueue: () => body(true) } as never) };
};
