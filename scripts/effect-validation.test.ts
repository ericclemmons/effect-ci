import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import test from "node:test"

const compiler = resolve("node_modules/effect-typescript/bin/tsc")
const fixture = () => {
  const directory = mkdtempSync(resolve(".effect-validation-"))
  writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
    extends: resolve("tsconfig.json"), files: ["example.ts"],
  }))
  return directory
}

test("Effect validation rejects errors, promoted warnings and suggestions, then accepts corrected code", () => {
  const directory = fixture()
  try {
    for (const [source, rule] of [
      ['Effect.succeed(1)', "floatingEffect"],
      ['export const failure = Effect.fail(new Error("failure"))', "globalErrorInEffectFailure"],
      ['export const value = Effect.succeed(undefined)', "effectSucceedWithUndefined"],
      ['export const value = Effect.succeed(1)', undefined],
    ] as const) {
      writeFileSync(join(directory, "example.ts"), `import * as Effect from "effect/Effect"\n${source}\n`)
      const result = spawnSync(process.execPath, [compiler, "-p", directory, "--pretty", "false"], { encoding: "utf8" })
      if (result.error) throw result.error
      if (rule) {
        assert.notEqual(result.status, 0, result.stdout + result.stderr)
        assert.match(result.stdout, new RegExp(`error TS\\d+: .*effect\\(${rule}\\)`))
      } else assert.equal(result.status, 0, result.stdout + result.stderr)
    }
    const schema = JSON.parse(readFileSync("node_modules/@effect/tsgo/schema.json", "utf8"))
    const config = JSON.parse(readFileSync("tsconfig.json", "utf8"))
    const plugin = config.compilerOptions.plugins.find((item: { name: string }) => item.name === "@effect/language-service")
    const rules = Object.values(schema.definitions).find((value: any) => value.properties?.floatingEffect) as any
    for (const [rule, definition] of Object.entries(rules.properties) as Array<[string, { default?: string }]>) {
      if (definition.default === "warning" || definition.default === "suggestion") assert.equal(plugin.diagnosticSeverity[rule], "error", rule)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("Effect language server reports Effect diagnostics over LSP", { timeout: 20_000 }, async () => {
  const directory = fixture()
  const file = join(directory, "example.ts")
  const source = 'import * as Effect from "effect/Effect"\nEffect.succeed(1)\nexport const failure = Effect.fail(new Error("failure"))\nexport const empty = Effect.succeed(undefined)\n'
  writeFileSync(file, source)
  const server = spawn(process.execPath, [compiler, "--lsp", "--stdio"], { stdio: ["pipe", "pipe", "pipe"] })
  let buffer = Buffer.alloc(0), nextId = 0, stderr = ""
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  const send = (message: object) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message })
    server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }
  const request = (method: string, params?: object) => new Promise<any>((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    send({ id, method, params })
  })
  server.stderr.on("data", chunk => { stderr += chunk })
  server.on("error", error => { for (const item of pending.values()) item.reject(error) })
  server.on("exit", code => {
    for (const item of pending.values()) item.reject(new Error(`Language server exited ${code}: ${stderr}`))
  })
  server.stdout.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk])
    while (true) {
      const end = buffer.indexOf("\r\n\r\n")
      if (end < 0) return
      const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())?.[1])
      if (buffer.length < end + 4 + length) return
      const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString())
      buffer = buffer.subarray(end + 4 + length)
      if (message.method && message.id !== undefined) {
        send({ id: message.id, result: message.method === "workspace/configuration" ? message.params.items.map(() => ({})) : null })
      } else if (pending.has(message.id)) {
        const item = pending.get(message.id)!
        pending.delete(message.id)
        if (message.error) item.reject(new Error(JSON.stringify(message.error)))
        else item.resolve(message.result)
      }
    }
  })
  try {
    const initialized = await request("initialize", {
      processId: process.pid, rootUri: pathToFileURL(directory).href,
      capabilities: { textDocument: { diagnostic: {} } },
    })
    assert.ok(initialized.capabilities.diagnosticProvider)
    send({ method: "initialized", params: {} })
    const uri = pathToFileURL(file).href
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "typescript", version: 1, text: source } } })
    const diagnostics = await request("textDocument/diagnostic", { textDocument: { uri } })
    for (const rule of ["floatingEffect", "globalErrorInEffectFailure", "effectSucceedWithUndefined"]) {
      assert.ok(diagnostics.items.some((item: { message: string; severity: number }) =>
        item.severity === 1 && item.message.includes(rule)), JSON.stringify(diagnostics))
    }
    await request("shutdown")
    send({ method: "exit" })
  } finally {
    server.kill()
    rmSync(directory, { recursive: true, force: true })
  }
})
