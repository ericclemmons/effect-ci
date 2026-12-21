// The plan sandbox's `node:crypto` and global `crypto`: what Node and workerd answer the same. workerd has
// other hashes, curves and options, and answers some with no error, so every other call is refused.
import * as real from "node:crypto";
import { refuse } from "./plan-files.ts";

const hash = (name: string, algorithm: unknown) => typeof algorithm === "string" && /^(md5|sha1|sha224|sha256|sha384|sha512)$/i.test(algorithm)
  ? algorithm : refuse(`calls ${name} with ${String(algorithm)}, which the plan sandbox may answer differently`);
const none = (name: string) => () => refuse(`calls ${name}, which the plan sandbox may answer differently`);
const digest = async (algorithm: unknown, data: BufferSource) => {
  const name = typeof algorithm === "string" ? algorithm : (algorithm as { name?: unknown } | undefined)?.name;
  if (typeof name !== "string" || !/^sha-(1|256|384|512)$/i.test(name)) return refuse(`calls crypto.subtle.digest with ${String(name)}, which the plan sandbox may answer differently`);
  return subtleOf.digest(name, data);
};
const subtleOf = globalThis.crypto.subtle;
const web = globalThis.crypto;
/** The global `crypto`, and node:crypto's `webcrypto`. */
export const webcrypto = {
  getRandomValues: <T extends ArrayBufferView>(into: T) => web.getRandomValues(into as never) as T, randomUUID: () => web.randomUUID(),
  subtle: Object.fromEntries([...["encrypt", "decrypt", "sign", "verify", "generateKey", "deriveKey", "deriveBits", "importKey", "exportKey", "wrapKey", "unwrapKey"]
    .map(name => [name, none(`crypto.subtle.${name}`)]), ["digest", digest]]),
};
const known = {
  createHash: (algorithm: string, ...options: ReadonlyArray<unknown>) => options.length ? refuse("calls createHash with options") : real.createHash(hash("createHash", algorithm)),
  createHmac: (algorithm: string, key: real.BinaryLike, ...options: ReadonlyArray<unknown>) => options.length ? refuse("calls createHmac with options") : real.createHmac(hash("createHmac", algorithm), key),
  randomBytes: real.randomBytes, randomInt: real.randomInt, randomUUID: () => web.randomUUID(), timingSafeEqual: real.timingSafeEqual,
  getRandomValues: webcrypto.getRandomValues, webcrypto, subtle: webcrypto.subtle,
};
const all = { ...Object.fromEntries(Object.keys(real).filter(name => name !== "default").map(name => [name, function () { return none(`node:crypto ${name}`)(); }])), ...known } as Record<string, unknown>;
export default all;
export const { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual, getRandomValues, subtle, createCipheriv, createDecipheriv, createECDH, createDiffieHellman,
  createPrivateKey, createPublicKey, createSecretKey, createSign, createVerify, generateKeyPair, generateKeyPairSync, generateKeySync, getCiphers, getCurves, getHashes,
  hash: hashOnce, hkdf, hkdfSync, pbkdf2, pbkdf2Sync, scrypt, scryptSync, sign, verify, constants, X509Certificate, KeyObject } = all;
export { hashOnce as hash };
