// Who may sign in to the host: its Access application. Alchemy plans from its own record of the last
// deploy, so on its own it writes nothing when only Cloudflare changed since.
import { Action } from "alchemy/Action"
import { isResolved } from "alchemy/Diff"
import * as Provider from "alchemy/Provider"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import * as Access from "@distilled.cloud/cloudflare/zero-trust"
import type { Input } from "alchemy/Input"
import type { Output } from "alchemy/Output"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { signIn, type Application } from "./live-settings.ts"

// Discover the existing Access application once when adopting a host.
const ExistingHost = Action("ExistingHost", Effect.gen(function* () {
  const { accountId } = yield* yield* CloudflareEnvironment
  return ({ name }: { name: string }) => Effect.gen(function* () {
    const apps = yield* Access.listAccessApplicationsForAccount.items({ accountId }).pipe(Stream.runCollect)
    const matches = apps.filter(app => app.name === name)
    if (matches.length > 1) throw Error("Multiple Access applications have the host name")
    return { accessId: matches[0]?.id ?? undefined }
  })
}))

export const existingHost = (name: string) => ExistingHost({ name })

export const hostAccess = (options: { readonly name: string; readonly emails: ReadonlyArray<string>; readonly applicationId: Input<string> | Output<string | undefined>; readonly agents: Input<string> }) =>
{
  // Said outright: a rule left out is one Alchemy leaves as Cloudflare has it.
  const nothingElse = { exclude: [], require: [], approvalRequired: false, isolationRequired: false, purposeJustificationRequired: false }
  return Cloudflare.Access.Application("Access", {
    applicationId: options.applicationId, name: options.name, type: "self_hosted", sessionDuration: "24h", appLauncherVisible: false,
    policies: [
      { name: "operators", decision: "allow", include: options.emails.map(email => ({ email: { email } })), ...nothingElse },
      { name: "agents", decision: "non_identity", include: [{ serviceToken: { tokenId: options.agents } }], ...nothingElse },
    ],
  })
}

const live = (id: string, account?: string) => Effect.gen(function* () {
  const accountId = account ?? (yield* yield* CloudflareEnvironment).accountId
  const found = yield* Access.getAccessApplicationForAccount({ accountId, appId: id }).pipe(
    Effect.catchIf(error => ["AccessApplicationNotFound", "NotFound"].includes(error._tag), () => Effect.undefined))
  return found as Application | undefined
})
const same = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  JSON.stringify(left.map(email => email.toLowerCase()).sort()) === JSON.stringify(right.map(email => email.toLowerCase()).sort())

/** The native provider, except that a delete is checked. The host's own application is also updated whenever Cloudflare has other
 * access than this deploy, and a deploy nobody passed `--email` to writes the people it has at that moment. */
export const HostAccessProvider = Provider.effect(Cloudflare.Access.Application, Effect.gen(function* () {
  const native = yield* Provider.findProviderByType<Cloudflare.Access.Application>("Cloudflare.Access.Application")
  return {
    ...native,
    diff: Effect.fn(function* (input) {
      const action = yield* native.diff!(input)
      if (action || input.id !== "Access" || !input.output || !isResolved(input.news)) return action
      const wanted = signIn(input.news as Application), now = yield* live(input.output.applicationId), access = signIn(now)
      if (now?.name !== input.news.name || !("emails" in wanted) || !("emails" in access) || !same(wanted.emails, access.emails)) return { action: "update" } as const
      return undefined
    }),
    // Alchemy's own ignores a failed delete, and teardown would say it's gone.
    delete: Effect.fn(function* ({ output }) {
      const { accountId, applicationId: appId } = output
      const refused = yield* Access.deleteAccessApplicationForAccount({ accountId, appId }).pipe(Effect.as(undefined), Effect.catch(error => Effect.succeed(error)))
      for (let attempt = 0; yield* live(appId, accountId); attempt++) {
        if (refused) return yield* Effect.fail(refused)
        if (attempt === 3) return yield* Effect.die(Error(`Access application ${output.name} (${appId}) is still there after Cloudflare said it was deleted. Run teardown again.`))
        yield* Effect.sleep("1 second")
      }
    }),
    reconcile: Effect.fn(function* (input) {
      const id = input.output?.applicationId ?? input.news.applicationId
      const now = input.id === "Access" && id ? yield* live(id) : undefined
      if (!now) return yield* native.reconcile(input)
      const access = signIn(now), changed = (why: string) => Effect.die(Error(`Who may sign in was changed during this deploy, which can't write it back: ${why}. Access was left as it is.`))
      if ("unkept" in access && (access.mfa || process.env.EFFECT_CI_OPERATORS_CHOSEN !== "1")) return yield* changed(access.unkept)
      // How long a policy's sessions last is no setting of setup's: a write without it would drop it.
      const [operators, ...others] = (input.news.policies as ReadonlyArray<Cloudflare.Access.InlineApplicationPolicy>).map(policy => {
        const before = now.policies?.find(other => other.name === policy.name && other.decision === policy.decision)
        return { ...policy, ...(before?.sessionDuration ? { sessionDuration: before.sessionDuration } : {}) }
      })
      const include = process.env.EFFECT_CI_OPERATORS_CHOSEN === "1" || "unkept" in access ? operators!.include : access.emails.map(email => ({ email: { email } }))
      return yield* native.reconcile({ ...input, news: { ...input.news, policies: [{ ...operators!, include }, ...others] } })
    }),
  }
}))
