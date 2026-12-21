import { DurableObject } from "cloudflare:workers"
import { PackFill } from "./git-checkout-proxy.ts"

// SQLite values stop at 2 MB; an effect-ci checkout pack is ~15 MB.
const chunk = 1024 * 1024
const keep = 60 * 60 * 1000

/** One per pack key (`gitPackCache`): a run's checks fetch their commit's pack from Artifacts once. */
export class GitPackStore extends DurableObject {
  readonly #fill = new PackFill({
    read: () => {
      const sql = this.ctx.storage.sql
      sql.exec("CREATE TABLE IF NOT EXISTS pack (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
      const parts = sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM pack ORDER BY part").toArray().map(row => new Uint8Array(row.bytes))
      if (parts.length === 0) return undefined
      const pack = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0))
      parts.reduce((offset, part) => (pack.set(part, offset), offset + part.byteLength), 0)
      return pack
    },
    write: pack => {
      const sql = this.ctx.storage.sql
      sql.exec("CREATE TABLE IF NOT EXISTS pack (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
      sql.exec("DELETE FROM pack")
      for (let offset = 0; offset < pack.byteLength; offset += chunk) sql.exec("INSERT INTO pack (part, bytes) VALUES (?, ?)", offset / chunk, pack.slice(offset, offset + chunk))
    },
  })

  take() { return this.#fill.take() }
  /** Stored, without claiming the fill (a checkout's baseline). */
  has(): boolean {
    const sql = this.ctx.storage.sql
    sql.exec("CREATE TABLE IF NOT EXISTS pack (part INTEGER PRIMARY KEY, bytes BLOB NOT NULL)")
    return sql.exec<{ parts: number }>("SELECT count(*) AS parts FROM pack").one().parts > 0
  }
  async put(pack: Uint8Array) {
    this.#fill.put(pack)
    await this.ctx.storage.setAlarm(Date.now() + keep)
  }
  release() { this.#fill.release() }
  async alarm() { await this.ctx.storage.deleteAll() }
}
