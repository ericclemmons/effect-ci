// Artifacts normally answers a read within 0.3 s, and 0.6 s is the slowest in 90 timed pushes. But one call once
// took 112 s, and Git shows nothing until the host's first answer: it looked hung.

/** What a person reads then, in place of a push that hangs. */
export const notAnswering = "Cloudflare Artifacts isn't answering; try again in a minute";
/** Across an Object's calls an error keeps only its message. */
export const isNotAnswering = (error: unknown) => String(error).includes(notAnswering);

/** What `read` answers, asked a second time when the first says nothing for `ms`: about nine times the slowest seen.
 * Only for calls that change nothing. An answer to the first still counts while the second runs; `late` gets the one not used. */
export const answering = <A>(what: string, read: () => Promise<A>, late?: (unused: A) => unknown, ms = 5000): Promise<A> => new Promise((resolve, reject) => {
  let over = false, timer: ReturnType<typeof setTimeout> | undefined;
  const end = (tell: () => void) => { over = true; clearTimeout(timer); tell(); };
  const ask = (last: boolean) => {
    timer = setTimeout(() => {
      console.warn("[artifacts] no answer", { what, ms, asked: last ? 2 : 1 });
      if (last) end(() => reject(new Error(notAnswering))); else ask(true);
    }, ms);
    read().then(answer => {
      if (over) void Promise.resolve(late?.(answer)).catch(() => undefined); else end(() => resolve(answer));
    }, (error: unknown) => { if (!over) end(() => reject(error)); });
  };
  ask(false);
});
