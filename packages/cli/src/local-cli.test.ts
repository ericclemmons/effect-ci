import test from "node:test"
import { fileURLToPath } from "node:url"
import { assertDefersToLocalCli } from "./local-cli.fixture.ts"
import { cliVersion } from "./version.ts"

test("a global effect-ci defers to the project's installed effect-ci", () => {
  assertDefersToLocalCli(fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), cliVersion()!)
})
