// A vitest setup file for the oracle configs: with ORACLE_SHARD=<i>/<n>, a test runs only in
// the shard its full name hashes to, and is skipped in every other. Each test runs in exactly
// one of the n shards, a new test too, so n processes (or Containers) split even one file's
// tests between them. Without ORACLE_SHARD every test runs.
import { beforeEach } from "vitest"

const shard = process.env.ORACLE_SHARD?.match(/^(\d+)\/(\d+)$/)
if (process.env.ORACLE_SHARD && !shard) throw new Error(`ORACLE_SHARD is <i>/<n>, not ${process.env.ORACLE_SHARD}`)

/** FNV-1a: stable across processes and machines. */
const hash = (value: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 0x01000193) >>> 0
  return h
}

if (shard) {
  const [index, count] = [Number(shard[1]), Number(shard[2])]
  if (index < 1 || index > count) throw new Error(`no oracle shard ${index} of ${count}`)
  beforeEach(context => {
    const names: string[] = []
    for (let task: { name: string; suite?: unknown } | undefined = context.task; task; task = task.suite as typeof task) names.unshift(task.name)
    if (hash(`${context.task.file.name} > ${names.join(" > ")}`) % count !== index - 1) context.skip()
  })
}
