import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")

test("the homepage states no time or cost until a current run backs it (CLAIMS)", () => {
  // Five sections may show measured times: the two local runs, the profile, the superseded run, the merge queue and the pull request on GitHub.
  // Each says "dependencies unchanged", and its source note names release, commit or run, and date.
  const time = /\$\d|\d(\.\d+)?\s?(s|ms|seconds|minutes)\b/
  let rest = homepage.slice(homepage.indexOf('class="landing"'))
  // The race draws measured files only (src/components/landing/race.ts refuses samples), each with
  // its release, date and condition; a preview build (DOCS_PREVIEW=1) may show samples, marked.
  for (const [race] of homepage.matchAll(/<section class="wow"[^]*?(?=<nav class="different"|<footer class="end")/g)) {
  rest = rest.replace(race, "")
  if (process.env.DOCS_PREVIEW !== "1" && time.test(race.replace(/<[^>]+>/g, ""))) {
    assert.match(race, /effect-ci \d+\.\d+\.\d+, 20\d\d-\d\d-\d\d, one real run each, dependencies unchanged/, "the race names its release, date and condition")
    assert.doesNotMatch(race, /Sample data/, "samples stay out of a build that could be published")
  }
  }
  // The bill and the examples table show measured data only, with their rule beside them.
  const projects = homepage.match(/<section class="projects"[^]*?<h2 id="projects-title"[^]*?How the two sides compare[^]*?<\/section>/)?.[0] ?? ""
  assert.match(projects, /from the push to the last result/i, "the table says what it measures")
  // It is about what the reader does: no example's folder name, no word of our own (Eric, 2026-12-23).
  const read = projects.replace(/<[^>]+>/g, " ")
  assert.doesNotMatch(read, /supersede|\binputs?\b|fan-?out|\btraced?\b|zero-config|turbo-ci|workers-deploy|vite-react|docker-in|matrix/i, "the table speaks plainly")
  for (const [row] of projects.matchAll(/<details class="project"[^]*?<\/details>/g)) assert.match(row, /See the run on GitHub[^]*?Docs →/, "a row opens to GitHub's run and the docs")
  rest = rest.replace(projects, "")
  for (const id of ["automatic-caching", "profile", "supersede", "parallel-tests", "queue", "on-github"]) {
    const section = homepage.match(new RegExp(`<section class="feature[^"]*" id="${id}"[^]*?</section>`))?.[0] ?? ""
    rest = rest.replace(section, "")
    if (!time.test(section.replace(/<[^>]+>/g, ""))) continue
    assert.match(section, /dependencies unchanged/i, `${id}: a time names its condition`)
    assert.match(section, /data-source="[^"]*effect-ci \d+\.\d+\.\d+[^"]*\b[0-9a-f]{7,40}\b[^"]*\b20\d\d-\d\d-\d\d/, `${id}: a time names its release, commit or run, and date`)
  }
  const text = rest.replace(/<(style|script)[^]*?<\/\1>/g, "").replace(/<[^>]+>/g, "")
  assert.doesNotMatch(text, time)
  assert.doesNotMatch(rest, /class="ts"/, "timestamps only in the races and the recorded sections")
  for (const cut of ["reused-checks", "cost", "real-world", "run-replay", "case-study", "dogfood"]) assert.doesNotMatch(homepage, new RegExp(`id="${cut}"`), `${cut} was cut`)
  for (const page of ["effect-replay", "turbo-split-bench", "fanout-reuse-bench"]) assert.ok(!existsSync(resolve(output, "examples", page)), `${page} is not published`)
})

// Eric's timeline is the one of December 9 (commit 8b5cbe790). A redesign (#900) had replaced it without
// anyone noticing, and the wrong one was restored on 2026-12-23.
test("the races use Eric's timeline: ask him before changing its look", () => {
  const races = [...homepage.matchAll(/<div class="replay[^]*?<\/section>/g)].map(([race]) => race)
  assert.ok(races.length >= 1)
  for (const race of races) {
    for (const phase of ["Push", "Start", "Set up", "Install", "Checks", "Report"]) assert.match(race, new RegExp(`data-phase="\\w+"[^>]*></i>${phase}</li>`), `${phase} is named, not only coloured`)
    assert.match(race, /class="who"[^>]*>Effect CI<[^]*?class="who"[^>]*>GitHub Actions</, "both sides, by their names")
    for (const [bar] of race.matchAll(/<div class="bar"[^]*?<\/span>\s*<\/div>/g)) assert.match(bar, /class="seg" data-phase="(push|checks)" data-start="0"/, "both start at the same left edge")
    assert.match(race, /class="playhead"[^]*?type="range"/, "a scrubber through both sides")
    const typed = [...race.matchAll(/data-kind="cmd"[^>]*><span class="ts"[^>]*>[^<]*<\/span><span class="tx"[^>]*>([^<]*)</g)].map(([, text]) => text)
    assert.ok(typed.length >= 22, "the commands are there")
    // A commit in the graph carries the message its terminal types.
    for (const message of typed.flatMap(text => /-am (?:"|&quot;|&#34;)(.*?)(?:"|&quot;|&#34;)/.exec(text)?.[1] ?? [])) assert.match(race, new RegExp(`<text[^>]*>${message}</text>`), `the graph names ${message}`)
    assert.match(race, /class="git effect"[^]*?class="git github"/, "each side's Git graph is its step bar")
    const half = race.slice(race.indexOf('class="term"')).split('data-side="github"').map(side => [...side.matchAll(/data-kind="cmd"[^>]*><span class="ts"[^>]*>[^<]*<\/span><span class="tx"[^>]*>([^<]*)</g)].map(([, text]) => text))
    assert.deepEqual(half[0], half[1], "exactly the same Git commands on both sides")
  }
  // Seconds under every timeline (Eric: "the timelines must have their tick marks for seconds!").
  for (const [block, name] of [...homepage.matchAll(/<div class="bars[^]*?class="scrubber"/g)].map(([html]) => [html, "a race"]).concat([...homepage.matchAll(/<div class="lanes"[^]*?class="track"/g)].map(([html]) => [html, "the table"]))) {
    assert.ok([...block.matchAll(/class="tick[^>]*><b[^>]*>\d+s</g)].length >= 3, `${name} has its time axis`)
  }
  for (const race of races) for (const [axes] of [[[...race.matchAll(/class="bars[^]*?data-axis([^]*?)<\/div>/g)].map(([, axis]) => axis)]]) assert.ok(axes.length === 3 && axes.every(axis => axis === axes[0]), "the same ticks in both windows and under both")
  assert.match(races[0], /data-moment/, "the scrubber says its second")
  const source = ["Replay", "ReplayBars"].map(name => readFileSync(resolve(import.meta.dirname, `../src/components/landing/${name}.astro`), "utf8")).join("\n")
  for (const look of ["--ph-push: #ee7fac; --ph-wait: #257de0; --ph-setup: #f47230; --ph-install: #00b894; --ph-checks: #f2a600", "scaleX(var(--p, 1))", ".playhead::before", "border-radius: 50%", "pointermove", "data-current"]) assert.ok(source.includes(look), `Replay.astro lost ${look}`)
})

test("an unfinished part can't go live", () => {
  if (process.env.DOCS_PREVIEW !== "1") assert.doesNotMatch(homepage, /data-draft|draft: waits for|▒/, "only a preview shows what still waits for a result")
  assert.match(readFileSync(resolve(import.meta.dirname, "../src/components/landing/Draft.astro"), "utf8"), /if \(!preview\) throw/, "the build itself refuses it too")
  // The page shows one release of ours, and the hero's numbers are the table's.
  const data = name => readFileSync(resolve(import.meta.dirname, "../src/data", name), "utf8"), uses = JSON.parse(data("use-cases.json"))
  const released = [...new Set([...data("use-cases.json").matchAll(/"version": ?"([^"]+)"/g)].map(([, version]) => version))]
  assert.deepEqual([uses.final, released.length], [true, 1], "the table is final, on one release")
  for (const step of ["open", "affects-something", "affects-nothing", "merge-squash"]) assert.equal(JSON.parse(data(`race/vite-react-cloudflare/${step}.json`)).versions.effectCi, released[0], `the race's ${step} ran on the table's release`)
  const { whole, cheaperPercent } = uses.summary
  for (const [where, from, to] of [["the hero", '<header class="hero"', "</header>"], ["the table", 'id="projects"', "</section>"]]) {
    const at = homepage.indexOf(from), said = homepage.slice(at, homepage.indexOf(to, at)).replace(/<[^>]+>/g, "").replace(/\s+/g, " ")
    assert.match(said, new RegExp(`whole pull request is typically ${whole.median}× faster[^.]*? ${cheaperPercent}% cheaper`), `${where} says the median of whole pull requests`)
  }
})

test("nothing on the homepage is labelled as recorded, drawn or sped up", () => {
  const text = homepage.slice(homepage.indexOf('class="landing"')).replace(/<(style|script)[^]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ")
  assert.doesNotMatch(text, /● recorded|\billustration\b|Replayed \d|How it was measured/i)
})

test("About is separate from Getting started and Install keeps the setup instructions", () => {
  const navigation = sidebar()
  assert.ok(navigation.some(item => item.label === "About" && item.link === "/"))
  const gettingStarted = navigation.find(item => item.label === "Getting started").items
  assert.ok(gettingStarted.some(item => item.label === "Install" && item.link === "/install/"))
  assert.ok(!gettingStarted.some(item => item.link === "/"))
  const install = readFileSync(resolve(output, "install/index.html"), "utf8")
  assert.match(install, /id="try-it-locally"/)
  assert.match(install, /id="run-ci-on-your-own-cloudflare-host"/)
  assert.doesNotMatch(install, /data-replay/)
  assert.doesNotMatch(homepage, /id="try-it-locally"/)
})

test("the hero leads straight into the features; the walkthrough stays on Effect CI", () => {
  assert.doesNotMatch(homepage, /id="typical-ci-vs-effect-ci"|class="compare-all"/, "the at-a-glance table was cut")
  const walkthrough = readFileSync(resolve(output, "walkthrough/index.html"), "utf8")
  assert.doesNotMatch(walkthrough, /id="effect-ci-vs-github-actions"/)
  assert.doesNotMatch(walkthrough.slice(walkthrough.indexOf('<h1')), /GitHub Actions/)
})

test("the homepage is a landing page: prototype banner, then each value proposition with its proof", () => {
  const landing = homepage.slice(homepage.indexOf('class="landing"'))
  assert.match(landing, /class="banner"[^]*?Proof of concept[^]*?artifacts-ci[^]*?Effect Days[^]*?CI for Agentic Scale/, "the proof of concept banner leads")
  assert.match(landing, /\d× faster<\/a> than[^]*?\d+% cheaper<\/a>[^]*?on <a[^>]*>([¼⅓½]|\d+%) the compute/, "the numbers come from the data files")
  // The story zooms in: what it is and why now, what makes it different, the features in the order of the cycle, try it.
  const chapters = ["agents", "caching", "zero-config", "typescript", "events", "branch-protection", "merge-queue", "approvals", "secrets", "github"]
  const story = ["Effect Days", "CI for Agentic Scale", "25×", 'class="hub"', 'id="race"', 'id="price"', 'id="different"', ...["agents", "push-errors", "profile", "structured", "planning", "caching", "automatic-caching", "supersede", "parallel-tests", "zero-config", "scripts", "typescript", "types", "events", "any-event", "branch-protection", "protected-main", "trusted-checks", "merge-queue", "queue", "approvals", "ask", "secrets", "placeholders", "github", "on-github"].map(id => `id="${id}"`), 'id="projects"', 'id="try-it"']
  const places = story.map(part => landing.indexOf(part))
  for (const [i, place] of places.entries()) assert.ok(place > (places[i - 1] ?? -1), `${story[i]} comes after ${story[i - 1]}`)
  assert.doesNotMatch(landing, /✎|>\s*illustration/, "drawings carry no label; recordings do")
  assert.match(landing, /id="push-errors"[^]*?class="window[^"]*agent-loop[^]*?✗ main was not updated[^]*?✓ main →/, "the agent demo")
  // The agent asks its person and answers only after their yes, with the released lines.
  assert.match(landing.slice(landing.indexOf('id="push-errors"')), /CI is waiting for your approval\.[^]*?>Yes<[^]*?events send[^]*?I sent your approval[^]*?ask them (?:"|&quot;|&#34;)Approve CI run\?(?:"|&quot;|&#34;), and don(?:'|&#39;)t answer for them/, "the agent asks first")
  // H1, then a heading per theme, then its features: nothing else is an h2 between the table and the end.
  assert.deepEqual([...landing.slice(landing.indexOf('id="agents"') - 40, landing.search(/id="(projects|try-it)"/)).matchAll(/<h2[^>]* id="([^"]+)"/g)].map(([, id]) => id), chapters, "one h2 per chapter")
  const counts = /A check that passed on your branch counts on <code[^>]*>main<\/code>, as long as nothing it read has changed there\./g
  assert.equal(landing.match(counts)?.length, 1, "a branch's pass counts on main: said once")
  assert.match(landing.slice(landing.indexOf('id="trusted-checks"')), new RegExp(`^[^]{0,1500}?${counts.source}`), "under Branch protection")
  for (const [label, hatched] of [["why it failed", "Failed"], ["three commits", "Cancelled"]]) assert.match(landing.slice(landing.indexOf(label)), new RegExp(`^[^]*?class="hatched"[^>]*></i>${hatched}</li>`), `${hatched}: the hatched pills are in the legend`)
  const footer = landing.match(/<footer class="end" id="try-it"[^]*?<\/footer>/)?.[0] ?? ""
  assert.match(footer, /npm i -g cf[^]*?npm i -g effect-ci/, "the footer has the install lines")
  assert.deepEqual([...footer.matchAll(/<a [^>]*href="([^"]+)"/g)].map(([, href]) => href), ["/examples/features/", "https://github.com/ericclemmons/effect-ci"], "and two links: Docs, GitHub")
  assert.doesNotMatch(landing, /you and your agents|apps like yours/i, "the table's groups have Eric's titles")
  // The row of what's different: each links to its chapter, in the order of the chapters.
  const row = [...landing.match(/<nav class="different"[^]*?<\/nav>/)[0].matchAll(/href="#([^"]+)"/g)].map(([, id]) => id)
  assert.deepEqual(row, chapters.filter(id => id !== "github"))
  // On a host a step that several checks need runs once per check: no drawing or word may say otherwise.
  assert.doesNotMatch(landing.slice(landing.indexOf('id="ask"'), landing.search(/id="(secrets|github)"/)), />[^<]*install<\/text>/, "the plan of a push to a host has no shared install")
  assert.doesNotMatch(landing.replace(/<[^>]+>/g, " "), /install once|(install|build|step|prepare)s? runs? once|shared (install|build|step)/i, "no step is said to run once for all checks")
  // Two sides are always called the same, and every timeline has its seconds.
  assert.match(landing, /id="supersede"[^]*?<b[^>]*>Effect CI<\/b>[^]*?<b[^>]*>GitHub Actions<\/b>/)
  for (const [timeline] of landing.matchAll(/<div class="timeline(?![^"]*\bempty\b)[^]*?<div class="lane"/g)) assert.ok([...timeline.matchAll(/class="tick[^>]*><b[^>]*>\d+[sm]</g)].length >= 3, "a timeline has its time axis")
  assert.doesNotMatch(landing, />Source: |<details class="mrow"|cancel-in-progress: true\n/, "no source footers, no collapsed rows")
  assert.doesNotMatch(landing, /--delete-branch|--set-upstream|Prototype\.<\/strong> CI experiments/, "examples show intent only")
  assert.doesNotMatch(landing, /effect-ci-bench|0db135ec/, "no real account or namespace")
  // Every section names one differentiator and shows it running: a terminal, a graph or code.
  const sections = [...landing.matchAll(/<section class="feature[^"]*" id="([^"]+)"[^]*?(?=<section class="feature|<footer class="end"|<section class="case|<section class="projects"|<h2 class="chapter")/g)]
  assert.ok(sections.length >= 12, `${sections.length} sections`)
  // One window per demo: an editor over its terminal, or two panes split down the middle.
  const split = /class="panes[^"]*\btwo\b|class="window[^"]*\bide\b/
  assert.ok(sections.filter(([html]) => split.test(html)).length >= 3, "demos are one split window")
  assert.doesNotMatch(landing, /class="side typical/, "no separate side-by-side windows")
  for (const [html, id] of sections) assert.match(html, /class="term|class="graph|class="window|class="steps|class="compare|astro-code/, `${id} shows its proof`)
  // Real names and real output: no placeholder checks, no `# …` or `// …` standing in for code or actions.
  // The examples table names checks as the examples do.
  const told = landing.replace(/<section class="projects"[^]*?How the two sides compare/, "")
  assert.doesNotMatch(told, /check-a|check-b|🔏|# …|\/\/ …|# edit |push 2|4 of 4/, "no placeholders")
  for (const [html, id] of sections) if (/class="docs"/.test(html)) assert.match(html, /<a class="docs"[^>]*>Docs →<\/a>/, `${id}: a muted Docs → link on the headline row`)
  // One window: the code, the plan with its question, the terminal that waits. Every place that asks answers it.
  const asks = landing.slice(landing.indexOf('id="ask"'), landing.search(/id="(secrets|github)"/))
  assert.match(asks, /class="window[^"]*\bide\b[^>]*data-gate="\d+"/, "the run waits")
  for (const tab of ["file-terminal:ci.ts", "file-terminal:ci.steps.ts", "file-slack:ci.ts", "view:terminal", "view:dashboard", "view:slack", "view:phone"]) assert.ok(asks.includes(`data-tab-for="${tab}"`), tab)
  assert.ok(asks.match(/data-answer="yes"/g).length >= 4, "the terminal, dashboard, Slack and phone each say yes")
  assert.match(asks, /Approve\? \[y\/n, Enter to answer later\][^]*?data-answer="yes"[^]*?data-answer="no"/, "y and n answer the prompt")
  assert.doesNotMatch(asks, /GitHub Actions|\.github\/|github\.com/, "approvals have no GitHub equivalent")
  for (const cut of ["under-the-hood", "how-it-works", "concurrent", "effect-week-intro", "fast", "never-runs"]) assert.doesNotMatch(landing, new RegExp(`id="${cut}"`), `${cut} was cut`)
})

// The one docs page allowed to say Wrangler: the host page embeds the allowlisted receipt
// oidc-shared-app.json (NOWRANGLER-1, #703; scripts/cf-only.test.ts guards the rest of the repo).
const wranglerPages = ["apps/effect-ci/index.html"]

test("Wrangler is dead: never on the landing page, and no new docs page mentions it", () => {
  assert.doesNotMatch(homepage, /wrangler/i, "deploys use cf deploy")
  const allowed = new Set(wranglerPages)
  const pages = readdirSync(output, { recursive: true }).filter(file => String(file).endsWith("index.html"))
  // The page's own content, not the sidebar.
  const main = (html) => (html.match(/<main[^]*?<\/main>/)?.[0] ?? "").replace(/<script[^]*?<\/script>/g, "")
  const mentions = pages.filter(file => /wrangler/i.test(main(readFileSync(resolve(output, String(file)), "utf8"))))
  for (const file of mentions) assert.ok(allowed.has(String(file)), `${file} mentions Wrangler: use cf (agent symptom: deploy docs still say wrangler)`)
})
