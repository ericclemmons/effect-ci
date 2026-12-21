// Runs only inside the plan sandbox (plan-isolate.ts), as its `node:fs`: scripts/plan-sdk.mjs gives
// this module to the SDK and to the project. A path in the checkout answers from the pushed commit's
// files the host sent; one the host hasn't sent is noted in `needed`, and the host sends it and plans
// again. So a plan never mistakes "not sent" for "not there". Any other path is workerd's own.
import * as real from "node:fs";
import * as posix from "node:path";

/** What the pushed commit has at a path. */
export type CommitEntry = { readonly file: Uint8Array } | { readonly dir: ReadonlyArray<string> } | { readonly absent: true };

let checkout = "/workspace/repository";
let entries: Readonly<Record<string, CommitEntry>> = {};
const needed = new Set<string>();
// What a plan used that isn't in the commit: such a plan isn't the commit's, so the host plans in a Container.
const outside = new Set<string>();

export const provide = (cwd: string, files: Readonly<Record<string, CommitEntry>>) => { checkout = cwd; entries = files; needed.clear(); outside.clear(); };
export const takeNeeded = (): ReadonlyArray<string> => [...needed];
export const takeOutside = (): ReadonlyArray<string> => [...outside];

/** The repository path `path` names, or undefined outside the checkout. */
const inCheckout = (path: unknown): string | undefined => {
  const text = path instanceof URL ? decodeURIComponent(path.pathname) : typeof path === "string" ? path : undefined;
  if (text === undefined) return undefined;
  const absolute = posix.resolve(checkout, text);
  if (absolute === checkout) return "";
  if (absolute.startsWith(`${checkout}/`)) return absolute.slice(checkout.length + 1);
  if (!/^\/(tmp|bundle|dev)(\/|$)/.test(absolute)) outside.add(`reads ${absolute}, outside the checkout`);
  return undefined;
};
const entryAt = (path: string): CommitEntry => {
  if (path === ".git" || path.startsWith(".git/")) { outside.add(`reads ${path}, which a commit doesn't have`); return { absent: true }; }
  const entry = entries[path];
  if (!entry) needed.add(path);
  return entry ?? { absent: true };
};
const missing = (call: string, path: string) =>
  Object.assign(new Error(`ENOENT: no such file or directory, ${call} '${checkout}/${path}'`), { code: "ENOENT", syscall: call, path: `${checkout}/${path}` });
const wrong = (code: string, call: string, path: string) => Object.assign(new Error(`${code}: ${call} '${checkout}/${path}'`), { code, syscall: call });

export const existsSync = (path: real.PathLike): boolean => {
  const own = inCheckout(path);
  return own === undefined ? real.existsSync(path) : !("absent" in entryAt(own));
};
export const readFileSync = ((path: real.PathOrFileDescriptor, options?: any) => {
  const own = inCheckout(path);
  if (own === undefined) return real.readFileSync(path, options);
  const entry = entryAt(own);
  if ("dir" in entry) throw wrong("EISDIR", "read", own);
  if (!("file" in entry)) throw missing("open", own);
  const bytes = Buffer.from(entry.file);
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding ? bytes.toString(encoding) : bytes;
}) as typeof real.readFileSync;
export const readdirSync = ((path: real.PathLike, options?: any) => {
  const own = inCheckout(path);
  if (own === undefined) return real.readdirSync(path, options);
  if (options && typeof options === "object" && (options.withFileTypes || options.recursive)) throw new Error("readdirSync options aren't supported in the plan sandbox");
  const entry = entryAt(own);
  if ("file" in entry) throw wrong("ENOTDIR", "scandir", own);
  if (!("dir" in entry)) throw missing("scandir", own);
  return [...entry.dir];
}) as typeof real.readdirSync;
export const statSync = ((path: real.PathLike, options?: any) => {
  const own = inCheckout(path);
  if (own === undefined) return real.statSync(path, options);
  const entry = entryAt(own);
  if ("absent" in entry) { if (options?.throwIfNoEntry === false) return undefined; throw missing("stat", own); }
  return { isDirectory: () => "dir" in entry, isFile: () => "file" in entry, isSymbolicLink: () => false, size: "file" in entry ? entry.file.length : 0 };
}) as unknown as typeof real.statSync;
export const lstatSync = statSync as unknown as typeof real.lstatSync;
export const realpathSync = ((path: real.PathLike, options?: any) => {
  const own = inCheckout(path);
  if (own === undefined) return real.realpathSync(path, options);
  if (own !== "" && "absent" in entryAt(own)) throw missing("realpath", own);
  return own ? `${checkout}/${own}` : checkout;
}) as typeof real.realpathSync;
/** One path segment at a time, so only folders a pattern reaches are listed. */
export const globSync = ((pattern: string | ReadonlyArray<string>, options?: { readonly cwd?: string | URL }) => {
  const base = inCheckout(options?.cwd ?? checkout);
  if (base === undefined) return real.globSync(pattern as string, options as never);
  const found = new Set<string>();
  const visit = (at: string, parts: ReadonlyArray<string>) => {
    const entry = entryAt(posix.join(base, at) === "." ? "" : posix.join(base, at));
    const [part, ...rest] = parts;
    if (part === undefined) { if (!("absent" in entry)) found.add(at); return; }
    if (part === "**") visit(at, rest);
    if (!("dir" in entry)) return;
    if (!/[*?[{]/.test(part)) return visit(at ? `${at}/${part}` : part, rest);
    for (const name of entry.dir)
      if (part === "**" || posix.matchesGlob(name, part)) visit(at ? `${at}/${name}` : name, part === "**" ? parts : rest);
  };
  for (const one of typeof pattern === "string" ? [pattern] : pattern) visit("", one.split("/").filter(part => part && part !== "."));
  return [...found];
}) as unknown as typeof real.globSync;

// Everything else is workerd's own; named, since a bundler can't see through `export *` of an external.
export { accessSync, appendFileSync, chmodSync, closeSync, constants, copyFileSync, cpSync, createReadStream, createWriteStream, fstatSync, fsyncSync,
  mkdirSync, mkdtempSync, openSync, promises, readFile, readSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, utimesSync, writeFile,
  writeFileSync, writeSync } from "node:fs";
export default { ...real, existsSync, readFileSync, readdirSync, statSync, lstatSync, realpathSync, globSync };

/** The project's `node:child_process`: a plan that runs a command depends on more than the commit. */
const noCommand = (name: string) => (command: unknown): never => {
  outside.add(`runs a command as it plans (${name} ${String(command).slice(0, 80)})`);
  throw new Error(`${name} isn't available in the plan sandbox`);
};
export const [exec, execFile, execFileSync, execSync, fork, spawn, spawnSync] =
  ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"].map(noCommand) as Array<(command: unknown) => never>;
