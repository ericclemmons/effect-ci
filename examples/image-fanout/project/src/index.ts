import * as Effect from "effect/Effect";

export const greet = (name: string) => Effect.succeed(`Hello, ${name}!`);

export default {
  fetch: (request: Request) =>
    Effect.runPromise(
      greet(new URL(request.url).searchParams.get("name") ?? "world"),
    ).then((text) => new Response(text)),
} satisfies ExportedHandler;
