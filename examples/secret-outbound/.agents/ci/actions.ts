import * as CI from "@effect-ci/ci"

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source
  return yield* source.checkout()
})

export const authenticate = CI.step("authenticated request", function* () {
  const workspace = yield* checkout
  yield* workspace.exec(`node -e 'if (Object.hasOwn(process.env, "PROBE_TOKEN")) throw Error("credential in environment"); const r = await fetch("http://credential.ci/verify", { headers: { authorization: "Bearer effect-ci-placeholder" } }); if (!r.ok || !(await r.json()).authenticated) throw Error("authentication failed"); console.log("host-authentication-verified")'`)
}).pipe(CI.check)
