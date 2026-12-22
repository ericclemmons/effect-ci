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
import { chosenPeople, signIn, wantedPeople, type Application, type People } from "./sign-in.ts"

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

const rules = ({ emails, members }: People, accountId: string) =>
  [...(members ? [{ cloudflareAccountMember: { accountId } }] : []), ...emails.map(email => ({ email: { email } }))]

export const hostAccess = (options: { readonly name: string; readonly people: People; readonly accountId: string; readonly applicationId: Input<string> | Output<string | undefined>; readonly agents: Input<string> }) =>
{
  // Said outright: a rule left out is one Alchemy leaves as Cloudflare has it.
  const nothingElse = { exclude: [], require: [], approvalRequired: false, isolationRequired: false, purposeJustificationRequired: false }
  return Cloudflare.Access.Application("Access", {
    applicationId: options.applicationId, name: options.name, type: "self_hosted", sessionDuration: "24h", appLauncherVisible: false,
    policies: [
      { name: "operators", decision: "allow", include: rules(options.people, options.accountId), ...nothingElse },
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
 * access than this deploy, and whatever `ci setup`'s flags didn't name (emails, members) is written as it is at that moment. */
export const HostAccessProvider = Provider.effect(Cloudflare.Access.Application, Effect.gen(function* () {
  const native = yield* Provider.findProviderByType<Cloudflare.Access.Application>("Cloudflare.Access.Application")
  return {
    ...native,
    diff: Effect.fn(function* (input) {
      const action = yield* native.diff!(input)
      if (action || input.id !== "Access" || !input.output || !isResolved(input.news)) return action
      const own = input.output.accountId, wanted = signIn(input.news as Application, own), now = yield* live(input.output.applicationId), access = signIn(now, own)
      if (now?.name !== input.news.name || !("emails" in wanted) || !("emails" in access) || wanted.members !== access.members || !same(wanted.emails, access.emails)) return { action: "update" } as const
      return undefined
    }),
    // Alchemy's own ignores a failed delete, and teardown would say it's gone.
    delete: Effect.fn(function* ({ output }) {
      const { accountId, applicationId: appId } = output
      const refused = yield* Access.deleteAccessApplicationForAccount({ accountId, appId }).pipe(Effect.as(undefined), Effect.catch(error => Effect.succeed(error)))
      for (let attempt = 0; yield* live(appId, accountId); attempt++) {
        if (refused) return yield* refused
        if (attempt === 3) return yield* Effect.die(Error(`Access application ${output.name} (${appId}) is still there after Cloudflare said it was deleted. Run teardown again.`))
        yield* Effect.sleep("1 second")
      }
    }),
    reconcile: Effect.fn(function* (input) {
      const id = input.output?.applicationId ?? input.news.applicationId
      const now = input.id === "Access" && id ? yield* live(id) : undefined
      if (!now) return yield* native.reconcile(input)
      const { accountId } = yield* yield* CloudflareEnvironment, chosen = chosenPeople(process.env)
      const access = signIn(now, accountId), changed = (why: string) => Effect.die(Error(`Who may sign in was changed during this deploy, which can't write it back: ${why}. Access was left as it is.`))
      if ("unkept" in access && (access.mfa || !chosen.emails)) return yield* changed(access.unkept)
      // How long a policy's sessions last is no setting of setup's: a write without it would drop it.
      const [operators, ...others] = (input.news.policies as ReadonlyArray<Cloudflare.Access.InlineApplicationPolicy>).map(policy => {
        const before = now.policies?.find(other => other.name === policy.name && other.decision === policy.decision)
        return { ...policy, ...(before?.sessionDuration ? { sessionDuration: before.sessionDuration } : {}) }
      })
      const wanted = wantedPeople(process.env)
      const people = "unkept" in access ? wanted : { emails: chosen.emails ? wanted.emails : access.emails, members: chosen.members ? wanted.members : access.members }
      if (!people.emails.length && !people.members) return yield* changed("it would let no one sign in")
      const include = rules(people, accountId)
      return yield* native.reconcile({ ...input, news: { ...input.news, policies: [{ ...operators!, include }, ...others] } })
    }),
  }
}))
