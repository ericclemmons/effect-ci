// The commit a push ends in, read from the pack it came in: what `git push` sends is here before storage has it.
import { inflateSync } from "node:zlib";
import { objectId } from "./rebase.ts";

/** The parents of `commit`, when it is the pack's first object, as in every pack Git makes for a push of it. Its ID is the
 * hash of what was read, so this is as sure as reading it from storage. Undefined: ask storage. */
export const pushedParents = async (pack: Uint8Array, commit: string): Promise<ReadonlyArray<string> | undefined> => {
  if (new TextDecoder().decode(pack.subarray(0, 4)) !== "PACK") return undefined;
  let at = 12, byte = pack[at++] ?? 0, size = byte & 0x0f;
  // A whole commit, not a difference to another object.
  if ((byte >> 4 & 7) !== 1) return undefined;
  for (let shift = 4; byte & 0x80; shift += 7) { byte = pack[at++] ?? 0; size += (byte & 0x7f) * 2 ** shift; }
  if (size > 1_000_000) return undefined;
  try {
    // It ends where the commit does: the pack's other objects follow.
    const body = new Uint8Array(inflateSync(pack.subarray(at), { maxOutputLength: size }));
    if (await objectId({ type: "commit", body }) !== commit) return undefined;
    return [...new TextDecoder().decode(body).split("\n\n", 1)[0]!.matchAll(/^parent ([0-9a-f]{40})$/gm)].map(([, parent]) => parent!);
  } catch { return undefined; }
};
