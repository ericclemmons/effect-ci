import { DurableObject } from "cloudflare:workers"
import { PackFill, type MainBase } from "./git-checkout-proxy.ts"

// SQLite values stop at 2 MB; an effect-ci checkout pack is ~15 MB.
const chunk = 1024 * 1024
const keep = 60 * 60 * 1000
/** Pushed commits remembered as coming after main's base; main's own are few (`baseRefreshAfter`), and never make way for them. */
const pushedCommits = 200

/** One per pack key (`gitPackCache`): a run's checks fetch their commit's pack from Artifacts once. */
export class GitPackStore extends DurableObject {
  /** The pack once read or written: concurrent checks' takes skip SQLite and the 16 MB copy. */
  #memory: Uint8Array | undefined
  readonly #fill = new PackFill({
    read: () => this.#memory ??= this.#read(),
    write: pack => { this.#write(pack); this.#memory = pack },
  })

  #read(): Uint8Array | undefined {
      const sql = this.ctx.storage.sql
      sql.exec("CREATE TABLE IF NOT EXISTS pack (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
      const parts = sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM pack ORDER BY part").toArray().map(row => new Uint8Array(row.bytes))
      if (parts.length === 0) return undefined
      const pack = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0))
      parts.reduce((offset, part) => (pack.set(part, offset), offset + part.byteLength), 0)
      return pack
  }

  #write(pack: Uint8Array) {
      const sql = this.ctx.storage.sql
      sql.exec("CREATE TABLE IF NOT EXISTS pack (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
      sql.exec("DELETE FROM pack")
      for (let offset = 0; offset < pack.byteLength; offset += chunk) sql.exec("INSERT INTO pack (part, bytes) VALUES (?, ?)", offset / chunk, pack.slice(offset, offset + chunk))
  }

  take() { return this.#fill.take() }
  /** Stored, without claiming the fill (a checkout's baseline). */
  has(): boolean {
    if (this.#memory) return true
    const sql = this.ctx.storage.sql
    sql.exec("CREATE TABLE IF NOT EXISTS pack (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
    return sql.exec<{ parts: number }>("SELECT count(*) AS parts FROM pack").one().parts > 0
  }
  async put(pack: Uint8Array) {
    this.#fill.put(pack)
    if (!await this.ctx.storage.get("pinned")) await this.ctx.storage.setAlarm(Date.now() + keep)
  }
  release() { this.#fill.release() }
  /** Main's base pack: kept past the hour, until main moves (`unpin`). */
  async pin() {
    await this.ctx.storage.put("pinned", true)
    await this.ctx.storage.deleteAlarm()
  }
  /** Main moved: gone in `after` ms (checks reading it as their baseline finish first). */
  async unpin(after: number) {
    await this.ctx.storage.delete("pinned")
    await this.ctx.storage.setAlarm(Date.now() + after)
  }
  /** As a repository's main-base pointer (`${repository}:main-base`): which commit's pack is
   * pinned. Sets it to `commit`, and gives the one it replaces. */
  async base(): Promise<MainBase | undefined> {
    const kept = await this.ctx.storage.get<string | Record<string, number>>(["base", "landed", "pushed"])
    const commit = kept.get("base") as string | undefined
    return commit === undefined ? undefined : { commit, after: { ...kept.get("pushed") as Record<string, number> | undefined, ...kept.get("landed") as Record<string, number> | undefined } }
  }
  async swapBase(commit: string): Promise<string | undefined> {
    const previous = await this.ctx.storage.get<string>("base")
    // What came after the old base goes with it, in one write.
    await this.ctx.storage.put({ base: commit, landed: {}, pushed: {} })
    return previous
  }
  /** `commit` comes `distance` first parents after `base`: remembered while that is still the base. */
  async after(kind: "landed" | "pushed", base: string, commit: string, distance: number): Promise<void> {
    if (await this.ctx.storage.get("base") !== base) return
    const { [commit]: _, ...others } = await this.ctx.storage.get<Record<string, number>>(kind) ?? {}
    const known = Object.entries({ ...others, [commit]: distance })
    await this.ctx.storage.put(kind, Object.fromEntries(known.slice(-pushedCommits)))
  }
  async alarm() { this.#memory = undefined; await this.ctx.storage.deleteAll() }
}
