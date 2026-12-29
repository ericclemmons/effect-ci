import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { sidebar } from "../src/repository.mjs"

const output = resolve(import.meta.dirname, "../dist")
const homepage = readFileSync(resolve(output, "index.html"), "utf8")

test("the homepage states no time or cost until a current run backs it (CLAIMS)", () => {
  // These sections may show measured times: the two local runs, the profile, what an agent did with one, the superseded run, the merge queue and the pull request on GitHub.
  // Each says "dependencies unchanged", and its source note names release, commit or run, and date.
  const time = /\$\d|\d(\.\d+)?\s?(s|ms|seconds|minutes)\b/
  let rest = homepage.slice(homepage.indexOf('class="landing"'))
  // The race draws measured files only (src/components/landing/pr-flow.ts refuses samples), with
  // their release, date and condition; a preview build (DOCS_PREVIEW=1) may show samples, marked.
  for (const [race] of homepage.matchAll(/<section class="wow"[^]*?<\/section>/g)) {
  rest = rest.replace(race, "")
  if (process.env.DOCS_PREVIEW !== "1" && time.test(race.replace(/<[^>]+>/g, ""))) {
    assert.match(race, /effect-ci \d+\.\d+\.\d+, 20\d\d-\d\d-\d\d, real runs with the image loaded, dependencies unchanged/, "the race names its release, date and condition")
    assert.doesNotMatch(race, /Sample data/, "samples stay out of a build that could be published")
  }
  }
  // The bill and the examples table show measured data only, with their rule beside them.
  const projects = homepage.match(/<section class="projects"[^]*?<h2 id="projects-title"[^]*?How the two sides compare[^]*?<\/section>/)?.[0] ?? ""
  assert.match(projects, /from the push to the last result/i, "the table says what it measures")
  // It is about what the reader does: no example's folder name, no word of our own (Eric, 2026-12-23).
  const read = projects.replace(/<[^>]+>/g, " ")
  assert.doesNotMatch(read, /supersede|\binputs?\b|fan-?out|\btraced?\b|zero-config|turbo-ci|workers-deploy|vite-react|docker-in|matrix/i, "the table speaks plainly")
  for (const [row] of projects.matchAll(/<details class="project"[^]*?<\/details>/g)) assert.match(row, /(?=[^]*Docs →)[^]*See the run on GitHub/, "a row opens to GitHub's run and the docs")
  rest = rest.replace(projects, "")
  const bill = homepage.match(/<section class="price" aria-labelledby="price"[^]*?<\/section>/)?.[0] ?? ""
  assert.match(bill, /data-source="[^"]*effect-ci \d+\.\d+\.\d+, 20\d\d-\d\d-\d\d, one run a side, dependencies unchanged"/, "the bill names its run")
  // Three ways, the cheapest first. What GitHub's one job adds is calculated from the table's prices (price.ts), and says when it holds.
  const ways = bill.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
  assert.match(ways, /Pushes to a private repository Effect CI 1× the cost ~\$[\d.]+ to \$[\d.]+ \/ 1,000 pushes .*?Effect CI \+ GitHub Actions [\d.]+× the cost ~\$\d+ to \$\d+ \/ 1,000 pushes .*?GitHub Actions 8× the cost ~\$\d+ \/ 1,000 pushes /)
  assert.match(ways, /over a minute, GitHub bills two, and the saving is about gone/)
  rest = rest.replace(bill, "")
  // The lead demo is one recording on a laptop, with the times it had there.
  const lead = homepage.match(/<section class="lead-demo"[^]*?<\/section>/)?.[0] ?? ""
  assert.match(lead, /data-source="[^"]*effect-ci \d+\.\d+\.\d+[^"]*commit [0-9a-f]{7}, 20\d\d-\d\d-\d\d, dependencies unchanged/, "the lead demo names its release, commit and date")
  rest = rest.replace(lead, "")
  for (const id of ["profile-story", "split-suite", "on-github", "protected-main", "queue", "ask"]) {
    const section = homepage.match(new RegExp(`<section class="feature[^"]*" id="${id}"[^]*?</section>`))?.[0] ?? ""
    rest = rest.replace(section, "")
    if (!time.test(section.replace(/<[^>]+>/g, ""))) continue
    assert.match(section, /dependencies unchanged/i, `${id}: a time names its condition`)
    assert.match(section, /data-source="[^"]*effect-ci \d+\.\d+\.\d+[^"]*\b[0-9a-f]{7,40}\b[^"]*\b20\d\d-\d\d-\d\d/, `${id}: a time names its release, commit or run, and date`)
  }
  // The agent with the profile keeps its small print short: its docs section says the release, the machine and the rest.
  const cli = readFileSync(resolve(output, "packages/cli/index.html"), "utf8")
  assert.match(homepage, /id="profiling"[^]*?href="\/packages\/cli\/#make-ci-faster-from-its-profile"/)
  assert.match(cli.slice(cli.indexOf('id="make-ci-faster-from-its-profile"')), /2026-12-23: effect-ci 0\.1\.309 on an Apple\s+M2 Pro/, "the docs name release, machine and date")
  // Zero Config's terminals show a laptop's seconds (Eric, 2026-12-23: elapsed times wherever a run plays), all on one release.
  rest = rest.replace(/<section class="feature[^"]*" id="scripts"[^]*?<\/section>/, local => { assert.match(local, /data-source="[^"]*local ci run output, effect-ci \d+\.\d+\.\d+[^"]*20\d\d-\d\d-\d\d/); return "" })
  // The look inside a failed check: a story, no speed to compare. The page says what was ready before.
  rest = rest.replace(/<section class="feature[^"]*" id="failed-check"[^]*?<\/section>/, inside => {
    assert.match(inside, /data-source="Recorded on Cloudflare, effect-ci \d+\.\d+\.\d+, commits [0-9a-f]{7} and [0-9a-f]{7}, 20\d\d-\d\d-\d\d, image already built/)
    assert.match(inside, /Image already built\./)
    return ""
  })
  // Two histories on GitHub, each linked to its commits: the only other times.
  rest = rest.replace(/<div class="real"[^]*?<\/div>/, real => { assert.equal(real.match(/<a href="https:\/\/github\.com\//g).length, 2); return "" })
  rest = rest.replace(/<span class="times" aria-hidden="true"[^]*?<\/a>/, "")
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
    assert.ok(typed.length >= 8, "the commands are there")
    // A commit in the graph carries the message its terminal types.
    for (const message of typed.flatMap(text => /-a?m (?:"|&quot;|&#34;)(.*?)(?:"|&quot;|&#34;)/.exec(text)?.[1] ?? [])) assert.match(race, new RegExp(`<text[^>]*>${message}</text>`), `the graph names ${message}`)
    assert.match(race, /class="git effect"[^]*?class="git github"/, "each side's Git graph is its step bar")
    // GitHub's side is its Actions page (Eric, 2026-12-23): a run per push, with the same commits in the same order.
    const committed = typed.flatMap(text => /-a?m (?:"|&quot;|&#34;)(.*?)(?:"|&quot;|&#34;)/.exec(text)?.[1] ?? [])
    assert.deepEqual([...race.matchAll(/<p class="title"[^>]*>[^]*?<b[^>]*>([^<]*)</g)].map(([, text]) => text), committed, "the same commits on both sides")
    assert.equal([...race.matchAll(/class="finish"/g)].length, 2, "a line stays where the first side finished: in its window, and under both")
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
  const { whole, cheaperPercent } = uses.summary, fraction = { 88: "⅛" }[cheaperPercent]
  for (const [where, from, to] of [["the hero", '<header class="hero"', "</header>"], ["the table", 'id="projects"', "</section>"]]) {
    const at = homepage.indexOf(from), said = homepage.slice(at, homepage.indexOf(to, at)).replace(/<[^>]+>/g, "").replace(/\s+/g, " ")
    assert.match(said, new RegExp(`PR is ${whole.median}× faster[^.]*?(at ${fraction} of the cost| ${cheaperPercent}% cheaper)`), `${where} says the median of whole pull requests`)
  }
  const price = homepage.slice(homepage.indexOf('id="price"'))
  assert.doesNotMatch(price.slice(0, price.indexOf("</section>")), /faster/, "the price is about billing, not speed")
})

test("a shared link shows the homepage's own title, line and picture", () => {
  const { whole, cheaperPercent } = JSON.parse(readFileSync(resolve(import.meta.dirname, "../src/data/use-cases.json"), "utf8")).summary, cost = { 88: "⅛" }[cheaperPercent]
  const title = "Effect CI: CI for Agentic Scale", line = `Push straight to Effect CI, and a PR is ${whole.median}× faster than on GitHub Actions, at ${cost} of the cost.`
  const head = homepage.slice(0, homepage.indexOf("</head>"))
  const tag = name => { const all = [...head.matchAll(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`, "g"))]; assert.equal(all.length, 1, `one ${name}`); return all[0][1] }
  assert.deepEqual([...head.matchAll(/<title>([^<]*)</g)].map(([, text]) => text), [title])
  for (const name of ["og:title", "twitter:title"]) assert.equal(tag(name), title)
  for (const name of ["description", "og:description", "twitter:description"]) assert.equal(tag(name), line)
  const picture = "ci-for-agentic-scale.png"
  for (const name of ["og:image", "twitter:image"]) assert.equal(tag(name), `https://effect-ci-docs.ericclemmons.workers.dev/${picture}`)
  assert.equal(tag("twitter:card"), "summary_large_image")
  for (const name of ["og:image:alt", "twitter:image:alt"]) assert.match(tag(name), new RegExp(`${whole.median}× faster than GitHub Actions, at ${cost} of the cost`))
  const png = readFileSync(resolve(output, picture))
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630])
  assert.deepEqual([tag("og:image:width"), tag("og:image:height")], ["1200", "630"])
  assert.ok(png.length < 300_000, "small enough for every preview")
  // The picture is drawn by hand: new numbers need a new one, under a new name.
  assert.match(readFileSync(resolve(import.meta.dirname, "home-card.mjs"), "utf8").replaceAll("<br>", " ").replace(/<\/?i>/g, ""), new RegExp(`${whole.median}× faster than GitHub Actions, at ${cost} of the cost`), "the picture says the table's numbers")
  assert.match(readFileSync(resolve(output, "install/index.html"), "utf8"), /<title>Install \| Effect CI<[^]*?og:image" content="[^"]*\/og\/install\.png"/, "other pages keep theirs")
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
  assert.match(landing, /class="banner"[^]*?<blockquote cite="https:\/\/x\.com\/ericclemmons\/status\/2049726957839876288"[^]*?Couldn(?:'|&#39;)t sleep until I built this tonight[^]*?April 30, 2026/, "the post is in the page without X")
  assert.match(landing, /class="banner"[^]*?idealistic, data-driven proof of concept for what CI could be\.[^]*?artifacts-ci[^]*?Effect Days[^]*?shared with you\.[^]*?CI for Agentic Scale/, "the proof of concept banner leads")
  assert.match(landing, /\d× faster<\/a> than[^]*?>([⅛⅙⅕¼⅓½]|\d+%) of the cost<\/a>/, "the numbers come from the data files")
  // The story zooms in: what it is and why now, what makes it different, the features in the order of the cycle, try it.
  const chapters = ["profiling", "events", "caching", "zero-config", "typescript", "branch-protection", "merge-queue", "approvals", "secrets", "scalable", "github"]
  const story = ["Effect Days", "CI for Agentic Scale", "25×", 'class="hub"', 'id="different"', 'id="agents"', ...["profiling", "profile-story", "failed-check", "events", "any-event", "failed-on-main", "plan", "caching", "automatic-caching", "race", "zero-config", "scripts", "typescript", "types", "branch-protection", "protected-main", "merge-queue", "queue", "own-queue", "approvals", "ask", "secrets", "placeholders", "parallel-tests", "scalable", "step-size", "split-suite", "github", "on-github", "github-check"].map(id => `id="${id}"`), 'id="price"', 'id="projects"', 'id="try-it"']
  const places = story.map(part => landing.indexOf(part))
  for (const [i, place] of places.entries()) assert.ok(place > (places[i - 1] ?? -1), `${story[i]} comes after ${story[i - 1]}`)
  assert.doesNotMatch(landing, /✎|>\s*illustration/, "drawings carry no label; recordings do")
  assert.match(landing, /id="agents"[^]*?(\[remote rejected\] (?:\S+ -(?:>|&gt;) )?main[^]*?conflicts with main|✗ main was not updated)[^]*?✓ main →[^]*?id="profiling"/, "the agent demo leads")
  // The agent asks its person and answers only after their yes, with the released lines.
  assert.match(landing.slice(landing.indexOf('id="agents"'), landing.indexOf('id="profiling"')), /(CI is waiting for your approval\.[^]*?I sent your approval|The deploy waits for you\.[^]*?data-answer="yes"[^]*?Deployed)[^]*?ask them (?:"|&quot;|&#34;)[^?]+\?(?:"|&quot;|&#34;), and don(?:'|&#39;)t answer for them/, "the agent asks first")
  // H1, then a heading per theme, then its features: nothing else is an h2 between the table and the end.
  assert.deepEqual([...landing.slice(landing.indexOf('<div class="chapters"'), landing.search(/id="(projects|try-it)"/)).matchAll(/<h2[^>]* id="([^"]+)"/g)].map(([, id]) => id), chapters, "one h2 per chapter")
  // The story itself shows that main reuses the branch's pass; the window that said so is gone, its links lead here.
  assert.match(landing, /id="agents"[^]*?id="trusted-checks"[^]*?⚡ build: reused[^]*?✓ main →[^]*?id="profiling"/, "main reuses a branch's pass")
  const footer = landing.match(/<footer class="end" id="try-it"[^]*?<\/footer>/)?.[0] ?? ""
  assert.match(footer, /npm i -g cf[^]*?npm i -g effect-ci/, "the footer has the install lines")
  assert.deepEqual([...footer.matchAll(/<a [^>]*href="([^"]+)"/g)].map(([, href]) => href), ["/walkthrough/", "https://github.com/ericclemmons/effect-ci"], "and two links: Docs, GitHub")
  assert.match(footer.replace(/<[^>]+>/g, ""), /\$ ci run build[^]*?\$ cf auth login\n\$ ci setup/, "what to type next: here, then on a host")
  assert.ok(existsSync(resolve(output, "favicon.svg")), "browsers ask for /favicon.svg")
  assert.match(readFileSync(resolve(output, "examples/github-actions-bridge/index.html"), "utf8"), /effect-ci push/, "Keep GitHub links to the page with its workflow")
  assert.doesNotMatch(landing, /you and your agents|apps like yours/i, "the table's groups have Eric's titles")
  // The row of features is the navigation: every chapter, in the order of the page.
  const row = [...landing.match(/<nav class="different"[^]*?<\/nav>/)[0].matchAll(/href="#([^"]+)"/g)].map(([, id]) => id)
  assert.deepEqual(row, ["agents", ...chapters, "price"])
  assert.equal(landing.match(/<nav class="different"[^]*?<\/nav>/)[0].match(/<svg data-icon/g).length, row.length, "each with its icon")
  // The plan pictures show what `ci plan` prints, `install` included. On a host a step that several checks need runs once
  // per check: no word may say otherwise.
  const planOf = id => landing.match(new RegExp(`id="${id}"[^]*?</section>`))[0].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
  assert.doesNotMatch(landing.match(/id="any-event"[^]*?<\/section>/)[0], />ci plan</, "the lit code says what runs, no plan beside it (Eric, 2026-12-23)")
  // Two histories, never mixed: the picture's pull request took 6 minutes, Eric's own evening 65.
  assert.match(landing.match(/id="types"[^]*?<\/section>/)[0], /pull\/76"[^>]*>11 commits, 6 minutes<[^]*?This really happened: <a href="https:\/\/github\.com\/ericclemmons\/ericclemmons\/compare\/f64845c%5E\.\.\.ccc3be3"[^>]*>24 commits in 65 minutes</)
  assert.match(landing.match(/id="types"[^]*?<\/section>/)[0], /pull\/76"[^]*?alt="The commits of a pull request on GitHub: add ci, fix indentation ✗[^"]*ok this time ✓"/, "the pull request's picture says what it shows")
  assert.doesNotMatch(landing.match(/id="types"[^]*?<\/section>/)[0], /All checks have passed/)
  // The Problems panel has the compiler's own words, which stand in the code too, hidden.
  const mistakes = landing.match(/id="types"[^]*?<\/section>/)[0].replaceAll("&#39;", "'"), problem = mistakes.match(/data-problem[^>]*>([^<]+)</)[1]
  assert.match(mistakes, new RegExp(`twoslash-error-line[^>]*>\\s*${problem.replace(/[.?]/g, "\\$&")}`), "the compiler says it")
  assert.match(mistakes, /No problems have been detected in the workspace\.</)
  // GitHub's own box, not a drawing.
  assert.match(landing.match(/id="on-github"[^]*?<\/section>/)[0], /<img [^>]*alt="All checks have failed[^]*?<img [^>]*alt="All checks have passed/)
  assert.doesNotMatch(landing, /ntfy|on your phone/i, "no phone notifications")
  assert.match(landing.slice(landing.indexOf('id="profile-story"')), /^[^]*?file:Human" aria-selected="true"[^]*?file:Agent/, "Built-In Profiling opens with the human's terminal")
  assert.doesNotMatch(landing, /🎉/, "a terminal stops after its last real line")
  for (const [track] of landing.matchAll(/<ol class="track-steps"[^]*?<\/ol>/g)) assert.match(track, /class="done"/, "every row of steps ends with its check mark")
  // A refused push is one story: refused on main, saved on a branch, then on main.
  assert.match(planOf("protected-main"), /\[remote rejected\] main[^]*?is stored all the same[^]*?checks passed[^]*?✓ main →/, "one story of a refused fix")
  // The merge queue is off until ci.ts adds it: every ci.ts here with a MergeQueue handler has the layer, or gives it as its own queue.
  for (const [figure] of landing.matchAll(/<pre class="astro-code[^]*?<\/pre>/g)) {
    // The names' types on hover stay in `code`.
    const code = figure.replace(/<[^>]+>/g, "")
    if (/MergeQueue\b[^]*CI\.on\(|CI\.on\([^]*MergeQueue\b/.test(code)) assert.match(code, /mergeQueue\(/, code)
  }
  // A failed check on main has landed: the agent is asked, and nothing deploys before the fix.
  assert.match(planOf("failed-on-main"), /main → bfb8c81 .*?× test: failed .*?✓ ask agent.*?main stays at bfb8c81: this landed, and its checks failed(?:(?!✓ deploy).)*✓ main → d7e0699 .*?✓ deploy/)
  // Every name in the TypeScript sample shows its type.
  assert.ok(landing.match(/id="types"[^]*?<\/section>/)[0].match(/class="twoslash-hover"/g).length > 25, "types on hover")
  assert.doesNotMatch(landing.replace(/<[^>]+>/g, " "), /\bsigns? the pass|\bsigned\b/i, "a reused pass is the host's own record: no signature is checked")
  assert.doesNotMatch(landing.replace(/<[^>]+>/g, " "), /install once|(install|build|step|prepare)s? runs? once|shared (install|build|step)/i, "no step is said to run once for all checks")
  // Every timeline has its seconds.
  for (const [timeline] of landing.matchAll(/<div class="timeline(?![^"]*\bempty\b)[^]*?<div class="lane"/g)) assert.ok([...timeline.matchAll(/class="tick[^>]*><b[^>]*>\d+[sm]</g)].length >= 3, "a timeline has its time axis")
  assert.doesNotMatch(landing, />Source: |<details class="mrow"|cancel-in-progress: true\n/, "no source footers, no collapsed rows")
  assert.doesNotMatch(landing, /--delete-branch|--set-upstream|Prototype\.<\/strong> CI experiments/, "examples show intent only")
  assert.doesNotMatch(landing, /effect-ci-bench|0db135ec/, "no real account or namespace")
  // Every section names one differentiator and shows it running: a terminal, a graph or code.
  const sections = [...landing.matchAll(/<section class="feature[^"]*" id="([^"]+)"[^]*?(?=<section class="feature|<footer class="end"|<section class="case|<section class="projects"|<div class="chapter")/g)]
  assert.ok(sections.length >= 11, `${sections.length} sections`)
  // One window per demo: an editor over its terminal, or two panes split down the middle.
  const split = /class="demo|class="window[^"]*\bide\b/
  assert.ok(sections.filter(([html]) => split.test(html)).length >= 3, "demos are one split window")
  assert.doesNotMatch(landing, /class="side typical/, "no separate side-by-side windows")
  for (const [html, id] of sections) assert.match(html, /class="term|class="graph|class="window|class="demo|class="compare|astro-code/, `${id} shows its proof`)
  // Real names and real output: no placeholder checks, no `# …` or `// …` standing in for code or actions.
  // The examples table names checks as the examples do.
  const told = landing.replace(/<section class="projects"[^]*?How the two sides compare/, "")
  assert.doesNotMatch(told, /check-a\b|check-b\b|🔏|# …|\/\/ …|# edit |push 2\b(?!\.\d)/, "no placeholders")
  for (const [html, id] of sections) if (/class="docs"/.test(html)) assert.match(html, /<a class="docs"[^>]*>Docs →<\/a>/, `${id}: a muted Docs → link on the headline row`)
  // One window: the code and the plan, then the three places that ask at the same time. One answer, and all three say so.
  const asks = landing.slice(landing.indexOf('id="ask"'), landing.search(/id="(secrets|github)"/)), seen = asks.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
  assert.match(seen, /Terminal .*?\$ ci push .*?Approval requested: Ship it\?.*?Approve\? \[y\/n, Enter to answer later\] y n .*?Run Page .*?Waiting: Ship it\?.*?Approve Reject .*?Slack .*?# deploys .*?Ship it\?.*? Review /, "the question is in three places")
  assert.equal(seen.match(/Approved by ada@example\.com/g).length, 2, "the page and Slack say who; the terminal says Approved.")
  assert.equal(asks.match(/class="mouse"/g).length, 3, "a pointer goes to each place")
  assert.match(asks, /<button[^>]*data-opens-run[^>]*>Review/, "Slack's button opens the page, it approves nothing")
  assert.doesNotMatch(asks, /EFFECT_CI_ENV|class="track-steps"|decision/)
  for (const [email] of asks.matchAll(/[\w.]+@[\w-]+\.[a-z]+/g)) assert.equal(email, "ada@example.com", "only a made-up person")
  assert.doesNotMatch(asks, /GitHub Actions|\.github\/|github\.com/, "approvals have no GitHub equivalent")
  for (const cut of ["under-the-hood", "how-it-works", "concurrent", "effect-week-intro", "fast", "never-runs"]) assert.doesNotMatch(landing, new RegExp(`id="${cut}"`), `${cut} was cut`)
})

test("a look inside a failed check says what `ci ssh` does: the check runs again", () => {
  const [html] = homepage.match(/<section class="feature[^"]*" id="failed-check"[^]*?<\/section>/), words = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replaceAll("&#39;", "'").replaceAll("&gt;", ">")
  assert.match(words, /SSH Into a Failed Check .*?Only that check runs again\. When it fails, you're in its machine/)
  assert.doesNotMatch(words, /the same (machine|container)|where it failed|no new run|<host>/i, "it is a new run, in a machine of its own")
  assert.ok(html.indexOf("file:Human") < html.indexOf("file:Agent") && /file:Human" aria-selected="true"/.test(html), "the person's terminal comes first")
  // Both looks: the check fails, runs again, fails for the same reason, and one command finds it.
  const looks = [...html.matchAll(/data-tab-panel="file:(Human|Agent)"[^]*?<\/pre>/g)].map(([look]) => look.replace(/<[^>]+>/g, "\n").replaceAll("&#39;", "'").replaceAll("&gt;", ">").replaceAll("&quot;", '"'))
  assert.equal(looks.length, 2)
  // What a list leaves out is counted: shown and left out are all the libraries.
  const [, all] = words.match(/The image lacks (\d+) libraries\./), adds = text => assert.equal(text.match(/=> not found/g).length + Number(text.match(/… (\d+) more/)[1]), Number(all))
  for (const look of looks) adds(look)
  adds(html.match(/<code class="tool"[^>]*>libglib[^]*?<\/code>/)[0].replaceAll("&gt;", ">"))
  for (const look of looks) assert.match(look, /✓ test[^]*× test: failed[^]*look inside: ci ssh test[^]*\$ ci ssh test(?:\n| -- "ldd [^"]*")[^]*runs again: https:\/\/ci\.example\.com\/[^]*error while loading shared libraries: libglib-2\.0\.so\.0[^]*libglib-2\.0\.so\.0 => not found[^]*\$ ci push[^]*✓ posters [0-9a-f]{7}: checks passed/)
})

// The one docs page allowed to say Wrangler: the host page embeds the allowlisted receipt
// oidc-shared-app.json (NOWRANGLER-1, #703; scripts/cf-only.test.ts guards the rest of the repo).
const wranglerPages = ["apps/effect-ci/index.html"]

test("the homepage's animations stay cheap: no rule asks what is anywhere on the page", () => {
  // `body:has(…)` makes browsers check all 16,000 elements again for each line that appears.
  for (const [, href] of homepage.matchAll(/<link rel="stylesheet" href="([^"]+)"/g))
    assert.doesNotMatch(readFileSync(resolve(output, `.${href}`), "utf8"), /(?:^|[\s,{}>])(?:html|body|:root)[^\s,{}>]*:has\(/, `${href}: give the body an attribute instead (BaseLayout.astro)`)
})

test("Wrangler is dead: never on the landing page, and no new docs page mentions it", () => {
  assert.doesNotMatch(homepage, /wrangler/i, "deploys use cf deploy")
  const allowed = new Set(wranglerPages)
  const pages = readdirSync(output, { recursive: true }).filter(file => String(file).endsWith("index.html"))
  // The page's own content, not the sidebar.
  const main = (html) => (html.match(/<main[^]*?<\/main>/)?.[0] ?? "").replace(/<script[^]*?<\/script>/g, "")
  const mentions = pages.filter(file => /wrangler/i.test(main(readFileSync(resolve(output, String(file)), "utf8"))))
  for (const file of mentions) assert.ok(allowed.has(String(file)), `${file} mentions Wrangler: use cf (agent symptom: deploy docs still say wrangler)`)
})
