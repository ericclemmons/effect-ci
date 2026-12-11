import * as Effect from "effect/Effect";
import { expect, test } from "vitest";
import { greet } from "./index.ts";

test("greets by name", async () => {
  expect(await Effect.runPromise(greet("Effect CI"))).toBe(
    "Hello there, Effect CI!",
  );
});
