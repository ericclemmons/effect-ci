import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import test from "node:test"

const oxlint = (...args: ReadonlyArray<string>) => spawnSync("node_modules/.bin/oxlint", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

const cases = [
  ["Effect.succeed(1)", "floating-effect"],
  ['export const a = Effect.fail(new Error("no"))', "global-error-in-effect-failure"],
  ["export const a = Effect.succeed(undefined)", "effect-succeed-with-undefined"],
  ["export const a = async () => 1", "async-function"],
  ['export const a: unknown = JSON.parse("1")', "global-json"],
  ["export const a = process.env.HOME", "process-env"],
  ['throw new Error("no")', "no-throw"],
  ["try { Effect.runSync(Effect.void) } finally { }", "no-try"],
  ['export const a: number = "1"', "TS2322"],
  ["export const a = Effect.succeed(1)", undefined],
] as const

test("wrong types and each kind of rule reject bad code, and Effect code passes", () => {
  const directory = mkdtempSync(resolve("scripts/lint/fixture-"))
  try {
    for (const [index, [source]] of cases.entries())
      writeFileSync(join(directory, `${index}.ts`), `import * as Effect from "effect/Effect"\n${source}\n`)
    const { stdout, stderr } = oxlint("--type-check", "--format", "json", directory)
    const { diagnostics } = JSON.parse(stdout) as { readonly diagnostics: ReadonlyArray<{ readonly code: string; readonly filename: string }> }
    for (const [index, [source, rule]] of cases.entries()) {
      const codes = diagnostics.filter(({ filename }) => filename.endsWith(`/${index}.ts`)).map(({ code }) => code)
      if (rule) assert.ok(codes.some(code => code.includes(`(${rule}`)), `${source}: ${codes.join(", ") || "passed"}${stderr}`)
      else assert.deepEqual(codes, [], source)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("every rule Effect ships is an error, except the ones oxlint.config.ts turns off with a reason", () => {
  const shipped = new Set(readFileSync("node_modules/@effect/tsgo/oxlint-schema.json", "utf8").match(/(?<=")effecttsgo\/[a-z-]+(?=")/g))
  const config = JSON.parse(oxlint("--print-config").stdout) as { readonly rules: Record<string, string | ReadonlyArray<string>> }
  const level = (rule: string) => [config.rules[rule]].flat()[0]
  assert.ok(shipped.size > 150, `${shipped.size} rules`)
  assert.deepEqual([...shipped].filter(rule => !["deny", "error"].includes(level(rule) ?? "off")).sort(),
    ["api-stability-leak", "experimental-api-usage", "missing-pipeable-signature", "prefer-effect-array", "prefer-effect-record",
      "prefer-effect-string", "schema-class-missing-brand", "strict-boolean-expressions", "unstable-api-usage"].map(rule => `effecttsgo/${rule}`))
})
