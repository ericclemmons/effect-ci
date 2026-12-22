// Oxlint plugin: `throw` and `try`/`catch` anywhere, which no Effect rule covers outside an Effect.
const report = (type, message) => ({
  create: context => ({ [type]: node => context.report({ node, message }) }),
})

export default {
  meta: { name: "effect-ci" },
  rules: {
    "no-throw": report("ThrowStatement", "Fail with a tagged error instead: `return yield* new MyError({ … })`."),
    "no-try": report("TryStatement", "Use Effect.try, Effect.tryPromise or Effect.acquireRelease instead of try/catch/finally."),
  },
}
