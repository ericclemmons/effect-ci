// A step has a placeholder of each secret, never the value (secret-proxy.ts). A deploy that uploads one would put it live and still pass,
// so the host breaks off such an upload to Cloudflare's Workers and Pages: Cloudflare keeps nothing of an upload that breaks off, checked on
// 23 December 2026 with a Worker, a static file and a secret, each cut in its last bytes. The value is never filled in here.
// Not seen: another cloud, a container image, a compressed file, and a value the build changed first.

/** `text` as base64 writes it inside something longer: it depends on where it starts. */
const inBase64 = (text: string): ReadonlyArray<string> => [0, 1, 2].map(at =>
  btoa("\0".repeat(at) + text).slice(Math.ceil(at * 8 / 6), Math.floor((at + text.length) * 8 / 6)));

/** What may not be in an upload: `text`, which stands for the secret `name`. `asset: false`: a page may show it, as our own docs do. */
export interface Unfilled { readonly name: string; readonly text: string; readonly asset?: false }
/** What a proxy refuses, and where it says so. */
export interface Refusal { readonly unfilled: ReadonlyArray<Unfilled>; readonly refused: (name: string, why: string) => void }
/** A static file, not a Worker's code or settings. */
const isAsset = (url: URL) => /\/assets\//.test(url.pathname)

/** Whether a request writes a Worker, its files, its settings or its secrets, or a Pages project, whose files go to an address without the account. */
const uploads = (request: Request, url: URL) => url.hostname === "api.cloudflare.com" && !["GET", "HEAD"].includes(request.method) &&
  /^\/client\/v4\/(accounts\/[^/]+\/)?(workers|pages)\//.test(url.pathname);

const why = (name: string, url: URL) => `${name} is a placeholder in this step, and this upload has it in place of the value. The host stopped the upload. ` +
  (isAsset(url) ? "A value for the browser isn't a secret: put it in a file of the project, such as .env.production, or write it in the command."
    : `If it is a secret of the Worker, take it out of the deploy and set it on the Worker once: cf workers secrets update ${name} --worker <name>. A deploy keeps it. If it is a value in the code, put it in a file of the project, or write it in the command.`);

/** Sends `request` on, and breaks off when its body holds one of `unfilled`: `refused` gets the reason, and so does the client. */
export const sendUpload = async (request: Request, refusal: Refusal | undefined, upstream: (request: Request) => Promise<Response>): Promise<Response> => {
  const url = new URL(request.url), refused = refusal?.refused ?? (() => {}), unfilled = refusal?.unfilled.filter(({ asset }) => asset !== false || !isAsset(url)) ?? [];
  if (!unfilled.length || !request.body || !uploads(request, url)) return upstream(request);
  const looks = unfilled.flatMap(({ name, text }) => [text, ...inBase64(text)].map(form => ({ name, form }))), keep = Math.max(...looks.map(({ form }) => form.length)) - 1;
  const length = request.headers.get("content-length");
  // Some addresses want to know the length first. Cut short, such an upload is certainly incomplete.
  const { readable, writable } = length !== null && typeof FixedLengthStream === "function" ? new FixedLengthStream(Number(length)) : new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter(), source: ReadableStream<Uint8Array> = request.body;
  let found: string | undefined;
  const pump = async () => {
    const decoder = new TextDecoder("latin1");
    /** The end of what came: a placeholder may go on in the next chunk, so it isn't sent yet. */
    let held = new Uint8Array(), broken = false;
    for await (const chunk of source as unknown as AsyncIterable<Uint8Array>) {
      // The rest is read, so that the client gets the answer instead of a closed connection.
      if (found !== undefined || broken) continue;
      const all = new Uint8Array(held.length + chunk.length);
      all.set(held); all.set(chunk, held.length);
      const text = decoder.decode(all);
      found = looks.find(({ form }) => text.includes(form))?.name;
      if (found !== undefined) { void writer.abort(new Error("Upload refused")).catch(() => undefined); continue; }
      const send = Math.max(0, all.length - keep);
      held = all.slice(send);
      if (send) await writer.write(all.subarray(0, send)).catch(() => { broken = true; });
    }
    if (found !== undefined || broken) return;
    if (held.length) await writer.write(held).catch(() => undefined);
    await writer.close().catch(() => undefined);
  };
  // Its own failure, such as a client that went away, breaks the upload off too.
  const pumped = pump().catch(error => { void writer.abort(error).catch(() => undefined); });
  const [sent] = await Promise.allSettled([upstream(new Request(request, { body: readable, duplex: "half" } as RequestInit))]);
  if (found !== undefined) {
    await pumped;
    const message = why(found, url);
    refused(found, message);
    if (sent.status === "fulfilled") await sent.value.body?.cancel().catch(() => undefined);
    return Response.json({ success: false, errors: [{ code: 10400, message: `effect-ci: ${message}` }], messages: [], result: null }, { status: 400 });
  }
  if (sent.status === "rejected") throw sent.reason;
  return sent.value;
};
