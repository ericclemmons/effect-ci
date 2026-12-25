// Passes a person signed on their machine (`CI.signed`), and whether this host takes them (`CI.trust`).
//
// A signature says that whoever holds the key says these checks passed on exactly these files. It doesn't say that they ran:
// the key's holder can sign anything. So nothing here is on unless the project's landed ci.ts names the key, and the pass
// counts for the same Git tree only.
import { passesOf, signatureNamespace, type SignedPasses, type SignedStatement, type TrustedKeys } from "@effect-ci/ci/internal";

const maximumStatement = 16 * 1024, maximumSignature = 2 * 1024;
/** What is kept of one repository: the newest trees, and a few signatures of each. */
export const keptTrees = 200, keptSignatures = 16;

const utf8 = new TextEncoder();
const field = (value: Uint8Array): Uint8Array => {
  const bytes = new Uint8Array(4 + value.length);
  new DataView(bytes.buffer).setUint32(0, value.length);
  bytes.set(value, 4);
  return bytes;
};
const joined = (...parts: ReadonlyArray<Uint8Array>) => {
  const bytes = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return bytes;
};
/** Reads SSH's length-prefixed fields. Undefined past the end. */
const reader = (bytes: Uint8Array) => {
  let at = 0;
  const next = () => {
    if (at + 4 > bytes.length) return undefined;
    const length = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    if (at + 4 + length > bytes.length) return undefined;
    const value = bytes.subarray(at + 4, at + 4 + length);
    at += 4 + length;
    return value;
  };
  return { next, ended: () => at === bytes.length };
};
const text = (bytes: Uint8Array | undefined) => bytes && new TextDecoder().decode(bytes);
const base64 = (value: string) => { try { return Uint8Array.from(atob(value), character => character.charCodeAt(0)); } catch { return undefined; } };
const same = (left: Uint8Array | undefined, right: Uint8Array | undefined) => !!left && !!right && left.length === right.length && left.every((byte, at) => byte === right[at]);

/** Whether `key` (`ssh-ed25519 AAAA…`) made this `ssh-keygen -Y sign` signature of `statement`, for effect-ci (OpenSSH's PROTOCOL.sshsig). */
export const signedBy = async (key: string, { statement, signature }: SignedStatement): Promise<boolean> => {
  const armored = /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----\n?$/.exec(signature)?.[1];
  const blob = armored === undefined ? undefined : base64(armored.replaceAll("\n", "")), magic = utf8.encode("SSHSIG");
  if (!blob || !same(blob.subarray(0, 6), magic) || !same(blob.subarray(6, 10), new Uint8Array([0, 0, 0, 1]))) return false;
  const fields = reader(blob.subarray(10)), publicKey = fields.next(), namespace = fields.next(), reserved = fields.next(), algorithm = fields.next(), made = fields.next();
  if (!publicKey || !namespace || !reserved || !algorithm || !made || !fields.ended()) return false;
  const hash = { sha256: "SHA-256", sha512: "SHA-512" }[text(algorithm)!];
  if (text(namespace) !== signatureNamespace || !hash || !same(publicKey, base64(key.split(" ")[1] ?? ""))) return false;
  const ofKey = reader(publicKey), keyKind = text(ofKey.next()), raw = ofKey.next(), ofSignature = reader(made), signatureKind = text(ofSignature.next()), value = ofSignature.next();
  if (keyKind !== "ssh-ed25519" || signatureKind !== "ssh-ed25519" || raw?.length !== 32 || value?.length !== 64 || !ofKey.ended() || !ofSignature.ended()) return false;
  const digest = new Uint8Array(await crypto.subtle.digest(hash, utf8.encode(statement)));
  const imported = await crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, "Ed25519", false, ["verify"]);
  return crypto.subtle.verify("Ed25519", imported, value as Uint8Array<ArrayBuffer>, joined(magic, field(namespace), field(reserved), field(algorithm), field(digest)));
};

/** Where they are kept (host-object.ts). Kept unread: a signature is looked at when a check may use it. */
export interface SignedStore {
  addSigned(repo: string, tree: string, signed: SignedStatement): Promise<void>;
  signedFor(repo: string, tree: string): Promise<ReadonlyArray<SignedStatement>>;
}

/** POST /git/<repo>.git/signed, from `ci run` on a person's machine, signed in to the host as their `git push` is. */
export const receiveSigned = async (request: Request, repo: string, store: SignedStore): Promise<Response> => {
  const body = await request.text();
  let sent: Partial<SignedStatement> | null = null;
  if (body.length <= maximumStatement * 2) { try { sent = JSON.parse(body) as Partial<SignedStatement> | null; } catch { /* Not one. */ } }
  const passes = typeof sent?.statement === "string" && sent.statement.length <= maximumStatement ? passesOf(sent.statement) : undefined;
  if (!passes || passes.repository !== repo || typeof sent?.signature !== "string" || sent.signature.length > maximumSignature)
    return new Response(`Not a signed pass of ${repo}\n`, { status: 400 });
  await store.addSigned(repo, passes.tree, { statement: sent.statement!, signature: sent.signature });
  return new Response(null, { status: 204 });
};

/** Who signed it and where it ran, or why the check runs here, for people. */
export type SignedAnswer = { readonly by: string; readonly machine: string } | { readonly no: string };

/** Whether a signed pass stands in for step `check` on the files of `tree`. `trusted`: whose the landed ci.ts takes for this
 * step, asked only once there is a signed pass to look at. */
export const signedPass = async ({ store, repo, tree, check, trusted }: { readonly store: Pick<SignedStore, "signedFor">; readonly repo: string; readonly tree: string;
  readonly check: string; readonly trusted: () => Promise<TrustedKeys | undefined> }): Promise<SignedAnswer> => {
  const signed = (await store.signedFor(repo, tree)).flatMap(each => {
    const passes = passesOf(each.statement);
    return passes?.repository === repo && passes.tree === tree && passes.checks.includes(check) ? [{ ...each, passes }] as ReadonlyArray<SignedStatement & { passes: SignedPasses }> : [];
  });
  if (!signed.length) return { no: "nobody signed a pass of these files" };
  const keys = await trusted();
  if (!keys || !Object.keys(keys).length) return { no: "signed, but main's ci.ts doesn't trust that" };
  for (const each of signed) for (const [by, key] of Object.entries(keys)) if (await signedBy(key, each)) return { by, machine: each.passes.machine };
  return { no: "signed, but not by a key main's ci.ts trusts" };
};
