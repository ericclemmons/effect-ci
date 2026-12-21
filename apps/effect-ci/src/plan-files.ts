// Runs only inside the plan sandbox (plan-isolate.ts), as its `node:fs`: scripts/plan-sdk.mjs gives
// this module to the SDK and to the project. A path in the checkout answers from the pushed commit's
// files the host sent; one the host hasn't sent is noted in `needed`, and the host sends it and plans
// again. So a plan never mistakes "not sent" for "not there".
//
// Anything a plan Container would answer and this can't (a path outside the checkout, Git data, a
// file call it doesn't have) is `refuse`d: noted, then thrown. The note counts even when ci.ts
// catches the error, and the host plans in a Container instead.
import * as real from "node:fs";
import * as posix from "node:path";

/** What the pushed commit has at a path. */
export type CommitEntry = { readonly file: Uint8Array } | { readonly dir: ReadonlyArray<string> } | { readonly absent: true };

let checkout = "/workspace/repository";
let entries: Readonly<Record<string, CommitEntry>> = {};
const needed = new Set<string>();
const refusals = new Set<string>();

export const provide = (cwd: string, files: Readonly<Record<string, CommitEntry>>) => { checkout = cwd; entries = files; };
export const takeNeeded = (): ReadonlyArray<string> => [...needed];
export const takeRefusals = (): ReadonlyArray<string> => [...refusals];
/** This plan can't be made here, whatever ci.ts does with the error. `reason` follows "it". */
export const refuse = (reason: string): never => {
  refusals.add(reason);
  throw new Error(`The plan sandbox can't answer: ci.ts ${reason}`);
};

const entryAt = (path: string): CommitEntry => {
  if (path === ".git" || path.startsWith(".git/")) return refuse(`reads ${path}, which a commit doesn't have`);
  const entry = entries[path];
  if (!entry) needed.add(path);
  // Installed or not depends on the Container and its image.
  if (entry && "absent" in entry && /(^|\/)node_modules(\/|$)/.test(path)) return refuse(`reads ${path}, which a commit doesn't have`);
  return entry ?? { absent: true };
};

/** The repository path a call's `path` names ("" is the root), and what the commit has there. */
const lookup = (call: string, path: unknown): { readonly path: string; readonly entry: CommitEntry } => {
  const text = path instanceof URL && path.protocol === "file:" ? decodeURIComponent(path.pathname) : path;
  if (typeof text !== "string") return refuse(`calls ${call} with something other than a path`);
  const root = checkout.split("/").filter(Boolean);
  const at: Array<string> = text.startsWith("/") ? [] : [...root];
  const own = () => {
    if (at.length < root.length || root.some((part, index) => at[index] !== part)) return refuse(`reads ${posix.resolve(checkout, text)}, outside the checkout`);
    return at.slice(root.length).join("/");
  };
  let missing = false;
  for (const part of text.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") { at.push(part); continue; }
    // As the file system does it: `missing/../file` isn't there either.
    if (at.length > root.length && !("dir" in entryAt(own()))) missing = true;
    at.pop();
  }
  const found = own();
  const entry = missing ? { absent: true } as const : entryAt(found);
  return { path: found, entry: /\/\.?$/.test(text) && "file" in entry ? { absent: true } : entry };
};
const failed = (code: "ENOENT" | "EISDIR" | "ENOTDIR", call: string, path: string) => {
  const message = { ENOENT: "no such file or directory", EISDIR: "illegal operation on a directory", ENOTDIR: "not a directory" }[code];
  return Object.assign(new Error(`${code}: ${message}, ${call} '${checkout}/${path}'`), { code, syscall: call, path: `${checkout}/${path}` });
};
/** Refuses an option this doesn't have, so it's never ignored. */
const only = (call: string, options: unknown, known: Readonly<Record<string, ReadonlyArray<unknown>>>) => {
  if (options === undefined || options === null || typeof options === "string") return;
  if (typeof options !== "object") return refuse(`calls ${call} with an option the plan sandbox doesn't have`);
  for (const [name, value] of Object.entries(options))
    if (value !== undefined && !(name in known && (!known[name]!.length || known[name]!.includes(value)))) refuse(`calls ${call} with ${name}, which the plan sandbox doesn't have`);
};

export const existsSync = ((path: unknown): boolean =>
  path === undefined || path === null ? false : !("absent" in lookup("existsSync", path).entry)) as typeof real.existsSync;
export const accessSync = ((path: unknown, mode: number = 0): void => {
  // Whether it can be written or run depends on the checkout, not the commit's content.
  if (mode !== real.constants.F_OK && mode !== real.constants.R_OK) return refuse("calls accessSync for more than reading");
  const found = lookup("accessSync", path);
  if ("absent" in found.entry) throw failed("ENOENT", "access", found.path);
}) as typeof real.accessSync;
export const readFileSync = ((path: unknown, options?: any) => {
  only("readFileSync", options, { encoding: [], flag: ["r"] });
  const { path: own, entry } = lookup("readFileSync", path);
  if ("dir" in entry) throw failed("EISDIR", "read", own);
  if (!("file" in entry)) throw failed("ENOENT", "open", own);
  const bytes = Buffer.from(entry.file);
  const encoding = typeof options === "string" ? options : options?.encoding;
  return encoding && encoding !== "buffer" ? bytes.toString(encoding) : bytes;
}) as typeof real.readFileSync;
export const readdirSync = ((path: unknown, options?: any) => {
  if (typeof options === "string" && !/^utf-?8$/i.test(options)) return refuse(`calls readdirSync with ${options}`);
  only("readdirSync", options, { encoding: ["utf8", "utf-8", null], withFileTypes: [false], recursive: [false] });
  const { path: own, entry } = lookup("readdirSync", path);
  if ("file" in entry) throw failed("ENOTDIR", "scandir", own);
  if (!("dir" in entry)) throw failed("ENOENT", "scandir", own);
  // A checkout's root has its Git folder too. In Node's order, by bytes: a Git tree sorts `ci` after `ci-foo`.
  return (own === "" ? [".git", ...entry.dir] : [...entry.dir]).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}) as typeof real.readdirSync;
/** What a commit knows of a file; its times, owner and mode are the checkout's. */
const statsOf = (entry: CommitEntry) => {
  const no = () => false;
  const known: Record<string, unknown> = { isDirectory: () => "dir" in entry, isFile: () => "file" in entry, isSymbolicLink: no,
    isFIFO: no, isSocket: no, isBlockDevice: no, isCharacterDevice: no, ...("file" in entry ? { size: entry.file.length } : {}) };
  return new Proxy(known, {
    get: (target, name) => typeof name === "symbol" || name === "then" || Object.hasOwn(target, name) ? target[name as string] : refuse(`reads a file's ${name}, which a commit doesn't have`),
    ownKeys: () => refuse("lists a file's stats, which a commit doesn't have"),
  });
};
const statBy = (name: string) => ((path: unknown, options?: any) => {
  only(name, options, { throwIfNoEntry: [true, false], bigint: [false] });
  const { path: own, entry } = lookup(name, path);
  if ("absent" in entry) { if (options?.throwIfNoEntry === false) return undefined; throw failed("ENOENT", name.replace("Sync", ""), own); }
  return statsOf(entry);
}) as unknown as typeof real.statSync;
export const statSync = statBy("statSync");
// A commit's symlink never gets here: the host refuses a path through one.
export const lstatSync = statBy("lstatSync") as unknown as typeof real.lstatSync;
export const realpathSync = ((path: unknown, options?: any) => {
  if (typeof options === "string" && !/^utf-?8$/i.test(options)) return refuse(`calls realpathSync with ${options}`);
  only("realpathSync", options, { encoding: ["utf8", "utf-8", null] });
  // Node resolves the path before it looks.
  const { path: own, entry } = lookup("realpathSync", typeof path === "string" ? posix.resolve(checkout, path) : path);
  if ("absent" in entry) throw failed("ENOENT", "realpath", own);
  return own ? `${checkout}/${own}` : checkout;
}) as unknown as typeof real.realpathSync;
/** One path segment at a time, so only folders a pattern reaches are listed. */
export const globSync = ((pattern: string | ReadonlyArray<string>, options?: { readonly cwd?: string | URL }) => {
  only("globSync", options, { cwd: [], withFileTypes: [false] });
  const base = lookup("globSync", options?.cwd ?? checkout).path;
  const found = new Set<string>();
  const visit = (at: string, parts: ReadonlyArray<string>) => {
    const entry = entryAt(posix.join(base, at) === "." ? "" : posix.join(base, at));
    const [part, ...rest] = parts;
    if (part === undefined) { if (!("absent" in entry)) found.add(at || "."); return; }
    if (part === "**") visit(at, rest);
    if (!("dir" in entry)) return;
    if (!/[*?[{]/.test(part)) return visit(at ? `${at}/${part}` : part, rest);
    for (const name of entry.dir)
      if (part === "**" ? !name.startsWith(".") : posix.matchesGlob(name, part)) visit(at ? `${at}/${name}` : name, part === "**" ? parts : rest);
  };
  for (const one of typeof pattern === "string" ? [pattern] : pattern) {
    if (typeof one !== "string" || /^\/|\\|\(|(^|\/)\.\.?(\/|$)|\/$|\{[^}]*\/|^$|\/\//.test(one)) return refuse(`calls globSync with ${String(one)}, a pattern the plan sandbox doesn't have`);
    visit("", one.split("/"));
  }
  return [...found];
}) as unknown as typeof real.globSync;

const unknown = (name: string) => function () { return refuse(`calls node:fs ${name}, which the plan sandbox doesn't have`); };
const asked = { accessSync, existsSync, globSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync };
const promised = Object.fromEntries(["access", "lstat", "readFile", "readdir", "realpath", "stat"].map(name =>
  [name, async (...args: ReadonlyArray<unknown>) => (asked[`${name}Sync` as keyof typeof asked] as (...args: ReadonlyArray<unknown>) => unknown)(...args)]));
/** `node:fs/promises`: every other call is refused, even one whose rejection ci.ts handles. */
export const promises = { ...Object.fromEntries(Object.keys(real.promises).map(name =>
  [name, async () => refuse(`calls node:fs/promises ${name}, which the plan sandbox doesn't have`)])), ...promised, constants: real.constants } as unknown as typeof real.promises;
export const constants = real.constants;
const everything = { ...Object.fromEntries(Object.keys(real).filter(name => name !== "default").map(name => [name, unknown(name)])), ...asked, promises, constants } as unknown as typeof real;
export default everything;
// Named, for `import { … } from "node:fs"`.
export const { access, appendFile, appendFileSync, chmod, chmodSync, chown, chownSync, close, closeSync, copyFile, copyFileSync, cp, cpSync, createReadStream,
  createWriteStream, exists, fchmod, fchmodSync, fchown, fchownSync, fdatasync, fdatasyncSync, fstat, fstatSync, fsync, fsyncSync, ftruncate, ftruncateSync,
  futimes, futimesSync, glob, lchown, lchownSync, link, linkSync, lstat, lutimes, lutimesSync, mkdir, mkdirSync, mkdtemp, mkdtempSync, open, openAsBlob,
  openSync, opendir, opendirSync, read, readFile, readSync, readdir, readlink, readlinkSync, readv, readvSync, realpath, rename, renameSync, rm, rmSync,
  rmdir, rmdirSync, stat, statfs, statfsSync, symlink, symlinkSync, truncate, truncateSync, unlink, unlinkSync, unwatchFile, utimes, utimesSync, watch,
  watchFile, write, writeFile, writeFileSync, writeSync, writev, writevSync, Dir, Dirent, ReadStream, Stats, WriteStream } = everything as unknown as Record<string, any>;
