import type { Where } from "./profile.ts"

/** One call of a push, in ms from when the host had the code: before it is PUSH, after it CI. */
export interface PushCall { readonly where: Where; readonly name: string; readonly startMs: number; readonly endMs: number }
export interface PushTimes {
  /** When the code was stored, on the host's clock: what its runs' times count from. */
  readonly stored: number
  readonly calls: ReadonlyArray<PushCall>
}
