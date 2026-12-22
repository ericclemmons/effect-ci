// The `fs` and `child_process` that ci.ts and what it imports get: Node's own, which also say what they are asked.
import child_process from "node:child_process"
import fs from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { CodeUse } from "@effect-ci/ci/internal"

type Asked = (args: ReadonlyArray<unknown>) => ReadonlyArray<CodeUse>

let used: (use: CodeUse) => void = () => {}
/** Where they say it. */
export const reportCode = (report: (use: CodeUse) => void): void => { used = report }

/** ci.ts loaded one of the project's files. */
export const codeLoaded = (path: string): void => used({ kind: "file", path })

const pathOf = (value: unknown): string | undefined =>
  typeof value === "string" ? resolve(value) : value instanceof URL && value.protocol === "file:" ? fileURLToPath(value)
    : Buffer.isBuffer(value) ? resolve(value.toString()) : undefined
const at = (kind: "file" | "folder" | "write", value: unknown): ReadonlyArray<CodeUse> => {
  const path = pathOf(value)
  return path === undefined ? [] : [{ kind, path }]
}
const reads: Asked = ([path]) => at("file", path)
const writes: Asked = ([path]) => at("write", path)
const opens: Asked = ([path, flags]) => [...at("file", path), ...typeof flags === "string" && /[wa+]/.test(flags) || typeof flags === "number" && (flags & 3) !== 0 ? at("write", path) : []]
/** With `recursive`, every folder below is listed too. */
const lists: Asked = ([path, options]) => {
  const top = pathOf(path)
  if (top === undefined) return []
  const folders = [top]
  if ((options as { recursive?: boolean } | undefined)?.recursive)
    try { for (const entry of fs.readdirSync(top, { recursive: true, withFileTypes: true })) if (entry.isDirectory()) folders.push(join(entry.parentPath, entry.name)) } catch { /* It fails for ci.ts too. */ }
  return folders.map(folder => ({ kind: "folder", path: folder }))
}
const copies: Asked = ([from, to]) => [...at("file", from), ...at("write", to)]
const copiesFolder: Asked = ([from, to]) => [{ kind: "unseen", what: `copied '${String(from)}'` }, ...at("write", to)]
const globs: Asked = ([pattern]) => [{ kind: "unseen", what: `listed '${String(pattern)}'` }]

const files: Readonly<Record<string, Asked>> = {
  readFile: reads, stat: reads, lstat: reads, access: reads, exists: reads, readlink: reads, realpath: reads, createReadStream: reads, openAsBlob: reads,
  open: opens, readdir: lists, opendir: lists, glob: globs, copyFile: copies, cp: copiesFolder,
  writeFile: writes, appendFile: writes, truncate: writes, mkdir: writes, mkdtemp: ([prefix]) => typeof prefix === "string" ? [{ kind: "temporary", path: resolve(prefix) + (prefix.endsWith("/") ? "/" : "") }] : [], rm: writes, rmdir: writes, unlink: writes, chmod: writes, createWriteStream: writes,
  utimes: writes, rename: ([from, to]) => [...at("write", from), ...at("write", to)], link: ([, to]) => at("write", to), symlink: ([, to]) => at("write", to),
}
const ran = (what: string): ReadonlyArray<CodeUse> => [{ kind: "unseen", what: `ran '${what}'` }]
const shell: Asked = ([command]) => ran(String(command))
const program: Asked = ([file, args]) => ran([file, ...Array.isArray(args) ? args : []].join(" "))
const commands: Readonly<Record<string, Asked>> = { exec: shell, execFile: program, spawn: program, fork: program }

const watched = <Module extends object>(module: Module, asked: Readonly<Record<string, Asked>>): Module =>
  Object.fromEntries(Object.entries(module).map(([name, value]) => {
    const ask = asked[name.replace(/Sync$/, "")]
    return [name, typeof value !== "function" || !ask ? value : new Proxy(value, {
      apply: (target, self, args: ReadonlyArray<unknown>) => {
        for (const use of ask(args)) used(use)
        return Reflect.apply(target, self, args)
      },
    })]
  })) as Module

const promises = watched(fs.promises, files)
export const watchedModules: Readonly<Record<string, object>> = {
  fs: { ...watched(fs, files), promises }, "fs/promises": promises, child_process: watched(child_process, commands),
}
