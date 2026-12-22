// The homepage's measured times (measured.json). No value, no build: a missing number never ships.
const text = (value) => typeof value === "string" && value.trim() !== ""

/** Everything measured.json still lacks or gets wrong, one line each. */
export function problems({ date, version, project, measures, checks, rows, ranOn, also, excerpt }) {
  const found = []
  const need = (ok, what) => { if (!ok) found.push(what) }
  const seconds = (value, at) => need(Number.isFinite(value) && value > 0, at)
  need(/^20\d\d-\d\d-\d\d$/.test(date ?? ""), "date (YYYY-MM-DD)")
  need(/^\d+\.\d+\.\d+$/.test(version ?? ""), "version (x.y.z)")
  need(text(measures), "measures (where both clocks start and stop)")
  need(text(project.name), "project.name")
  need(text(project.what), "project.what (a few words)")
  need(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(project.fork ?? ""), "project.fork (https://github.com/owner/name)")
  need(text(project.without), "project.without (what our fork's workflow leaves out)")
  need(/^\d+$/.test(project.own?.run ?? ""), "project.own.run")
  seconds(project.own?.seconds, "project.own.seconds")
  need(checks.length > 0 && checks.every(text), "checks (their names)")
  need(rows.length > 0, "rows")
  for (const { id, label, column, tries } of rows) {
    need(text(label) && text(column), `rows.${id}.label and .column`)
    need(tries.length >= 3, `rows.${id}.tries (three or more, has ${tries.length})`)
    tries.forEach(({ commit, github, effect }, index) => {
      const at = `rows.${id}.tries[${index}]`
      need(/^[0-9a-f]{7,40}$/.test(commit ?? ""), `${at}.commit`)
      need(/^\d+$/.test(github?.run ?? ""), `${at}.github.run (a GitHub run number, as text)`)
      seconds(github?.seconds, `${at}.github.seconds`)
      need(Number.isFinite(github?.queued) && github.queued >= 0, `${at}.github.queued (seconds it waited for a runner)`)
      need(text(effect?.run), `${at}.effect.run`)
      need(effect?.url == null || /^https:\/\//.test(effect.url), `${at}.effect.url (https, or null)`)
      seconds(effect?.seconds, `${at}.effect.seconds`)
      need(Array.isArray(effect?.reran), `${at}.effect.reran`)
      for (const name of effect?.reran ?? []) need(checks.includes(name), `${at}.effect.reran: unknown check "${name}"`)
    })
  }
  need(text(ranOn.github), "ranOn.github")
  need(text(ranOn.effect), "ranOn.effect")
  for (const { id, from, samples } of also) {
    need(text(from), `also.${id}.from`)
    need(samples.length > 0, `also.${id}.samples`)
    samples.forEach((value, index) => {
      need(text(value.run), `also.${id}.samples[${index}].run`)
      seconds(value.seconds, `also.${id}.samples[${index}].seconds`)
    })
  }
  need(text(excerpt.run), "excerpt.run")
  need(excerpt.lines.length > 0 && excerpt.lines.every(line => typeof line === "string"), "excerpt.lines")
  need(!excerpt.lines.some(line => /[\w.]+@[\w-]+\.\w|(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/.test(line)), "excerpt.lines without an email address or account id")
  return found
}

export function median(samples) {
  const sorted = samples.map(({ seconds }) => seconds).sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
export const worst = (samples) => Math.max(...samples.map(({ seconds }) => seconds))

/** 2.44 → "2.4 s", 41.6 → "42 s", 72 → "1 m 12 s". */
export function duration(seconds) {
  if (seconds < 9.95) return `${seconds.toFixed(1)} s`
  const whole = Math.round(seconds)
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)} m ${whole % 60} s`
}

/** What the page shows. Throws while a value is missing, except in a local draft (MEASURED_DRAFT=1). */
export function measured(data, env = process.env) {
  const missing = problems(data)
  const draft = env.MEASURED_DRAFT === "1" && !env.CI
  if (missing.length && !draft) throw new Error(`apps/docs/src/measured.json is missing:\n  ${missing.join("\n  ")}`)
  const side = (runs) => ({ seconds: runs.length ? median(runs) : 0, time: runs.length ? duration(median(runs)) : "–", runs: runs.map(run => ({ ...run, time: duration(run.seconds) })) })
  const rows = data.rows.map(({ tries, ...row }) => {
    // Per check: in how many of these runs it ran again. Then: how many checks each run ran, least to most.
    const reran = data.checks.map(name => tries.filter(({ effect }) => effect.reran.includes(name)).length)
    const counts = tries.map(({ effect }) => effect.reran.length)
    const [least, most] = [Math.min(...counts), Math.max(...counts)]
    return { ...row, count: tries.length, commits: tries.map(({ commit }) => commit), reran,
      ran: !tries.length ? "–" : least === most ? `${most}` : `${least} to ${most}`,
      github: { ...side(tries.map(({ github }) => ({ ...github, url: `${data.project.fork}/actions/runs/${github.run}` }))),
        queued: tries.length ? duration(median(tries.map(({ github }) => ({ seconds: github.queued })))) : "–" },
      effect: side(tries.map(({ effect }) => effect)) }
  })
  return { ...data, draft: missing.length > 0, rows, own: { url: `${data.project.url}/actions/runs/${data.project.own.run}`, time: duration(data.project.own.seconds) }, longest: Math.max(1, ...rows.flatMap(({ github, effect }) => [github.seconds, effect.seconds])),
    also: data.also.map(({ samples, ...item }) => ({ ...item, count: samples.length, sources: samples.map(({ run }) => run),
      median: samples.length ? duration(median(samples)) : "–", worst: samples.length > 1 ? duration(worst(samples)) : undefined })) }
}
