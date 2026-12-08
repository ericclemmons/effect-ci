import { apiTokenCredentials, Credentials } from "@distilled.cloud/cloudflare/Credentials"
import { Provider } from "alchemy/Provider"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

/** Cloudflare credentials for a single API token. */
export const tokenCredentials = (apiToken: string): Credentials["Service"] =>
  Effect.succeed(apiTokenCredentials({ apiToken: Redacted.make(apiToken) }))

type Handler = (...args: ReadonlyArray<unknown>) => unknown

/**
 * Run one resource type's provider with its own Cloudflare credentials instead of the
 * deployment's, e.g. API tokens created by a login that may manage tokens.
 * Merge the result after the stack's providers so it replaces the default provider.
 */
export const withCredentials = <ROut, E, RIn>(
  type: string, provider: Layer.Layer<ROut, E, RIn>, credentials: Credentials["Service"],
): Layer.Layer<ROut, E, RIn> => {
  const tag = Provider(type) as unknown as Context.Key<unknown, Record<string, unknown>> & Effect.Effect<Record<string, unknown>>
  return Layer.effect(tag, Effect.map(tag, service => Object.fromEntries(Object.entries(service).map(([key, value]) =>
    [key, typeof value === "function" ? (...args: ReadonlyArray<unknown>) => {
      const result = (value as Handler)(...args)
      return Effect.isEffect(result) ? result.pipe(Effect.provideService(Credentials, credentials)) : result
    } : value])))).pipe(Layer.provide(provider)) as unknown as Layer.Layer<ROut, E, RIn>
}
