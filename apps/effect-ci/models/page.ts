// node apps/effect-ci/models/page.ts [<base commit>] [<summary file>] > page.html
// Every scene of ../domain, drawn from the files themselves, and on top what is different from the base commit's.
// So whoever reviews a pull request sees which behaviour changes. `.github/workflows/domain.yml` attaches it.
// The graph beside a scene knows its words (`says` below). A line with new ones is still there, only not drawn.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url)), folder = "apps/effect-ci/domain";
const areas = { landing: "Which commit is main at, and who hears what?", reuse: "Does an earlier pass still count?", approvals: "Who must say yes, and to exactly what?",
  shipping: "What is live, and may this commit replace it?", ownership: "Is this ours to change or delete?", access: "Who gets in, and which check gets which secret?" };
type Area = keyof typeof areas;
type Line = readonly [string, ...ReadonlyArray<string>];
/** One thing people wrote down: a scene with its lines in order, or a row of a table. */
interface Entry { readonly name: string; readonly happens?: ReadonlyArray<Line>; readonly cells?: ReadonlyArray<string>; readonly more?: string }
interface Section { readonly title: string; readonly columns?: ReadonlyArray<string>; readonly entries: ReadonlyArray<Entry> }

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
/** `whatRunsAgain` is what the files call it: "what runs again". What somebody types or a name in quotes stays as it is. */
const spaced = (name: string) => /^[a-z]+([A-Z][a-z]*)+$/.test(name) ? name.replace(/[A-Z]/g, letter => ` ${letter.toLowerCase()}`).replace("cloudflare", "Cloudflare").replace(/ git$/, " Git").replace(/ ci$/, " CI") : name;
const words = (name: string) => spaced(name).replace(/^./, letter => letter.toUpperCase());
/** Any value, as somebody would say it. */
const say = (value: unknown): string => Array.isArray(value) ? value.length ? value.map(say).join(value.some(each => String(each).includes(",")) ? "\n" : ", ") : "nothing"
  : isObject(value) ? Object.entries(value).map(([key, each]) => each === true ? spaced(key) : `${spaced(key)}: ${say(each)}`).join(" · ") || "nothing" : String(value);
/** A typed scene (landing): each `when` is a line, and what its `then` says follows on it. */
interface Step { readonly _tag: "When" | "Then"; readonly command?: object; readonly events?: ReadonlyArray<object> }
const typed = (what: object) => { const { _tag, ...fields } = what as { readonly _tag: string }; return `${_tag} ${Object.entries(fields).flatMap(([key, value]) => value === undefined ? [] : ["change", "result", "why", "question", "says", "what", "time"].includes(key) ? [String(value)] : [value === true ? spaced(key) : `${spaced(key)}: ${say(value)}`]).join(", ")}`.trim(); };
const linesOf = (steps: ReadonlyArray<Step>) => steps.reduce<Array<[string, ...string[]]>>((lines, { command, events = [] }) => command ? [...lines, [typed(command), ...events.map(typed)]] : (lines.at(-1)!.push(...events.map(typed)), lines), []);
const entryOf = (value: unknown, key?: string): Entry => {
  if (isObject(value) && Array.isArray(value["steps"])) { const { name, steps, ...rest } = value; return { name: String(name), happens: linesOf(steps as ReadonlyArray<Step>), ...(Object.keys(rest).length ? { more: say(rest) } : {}) }; }
  if (!isObject(value)) return { name: key ?? (Array.isArray(value) ? value.map(say).join(" → ") : say(value)), ...(key === undefined ? {} : { cells: [say(value)] }) };
  const { name = key, happens, ...rest } = value as { readonly name?: string; readonly happens?: ReadonlyArray<Line> }, more = Object.keys(rest).length ? say(rest) : undefined;
  return happens ? { name: name!, happens, ...(more ? { more } : {}) } : { name: name ?? more ?? "", ...(name === undefined || !more ? {} : { cells: [more] }) };
};
/** A typed row (access): the fields that `columns` names are its cells, and the others say which row it is. */
const rowOf = (row: Readonly<Record<string, unknown>>, heads: ReadonlyArray<string>): Entry => ({ name: say(Object.fromEntries(Object.entries(row).filter(([key]) => !heads.includes(key)))), cells: heads.map(head => say(row[head])) });

const sectionsOf = async (from: string): Promise<Readonly<Record<string, ReadonlyArray<Section>>>> => {
  const found: Record<string, Section[]> = {};
  for (const area of Object.keys(areas)) {
    const sections: Section[] = found[area] = [], at = (file: string) => join(from, area, file);
    for (const file of ["scenes.ts", "protected.ts"]) {
      if (!existsSync(at(file))) continue;
      // `places` (reuse): what the fields of a table's rows are called at the top of it.
      const { columns = {}, places = {}, ...all } = await import(pathToFileURL(at(file)).href) as { readonly columns?: Readonly<Record<string, ReadonlyArray<string>>>; readonly places?: Readonly<Record<string, string>> } & Readonly<Record<string, unknown>>;
      // As in the file: a module lists its exports by name.
      const order = [...readFileSync(at(file), "utf8").matchAll(/^export const (\w+)/gm)].map(([, name]) => name!).filter(name => name in all && !Object.values(columns).includes(all[name] as never));
      for (const name of order) {
        const value = all[name], inPlaces = Array.isArray(value) ? Object.keys(places).filter(place => isObject(value[0]) && place in value[0]) : [], heads = columns[name] ?? (inPlaces.length ? inPlaces : undefined);
        sections.push({ title: words(name), ...(heads ? { columns: Array.isArray(value) ? heads.map(head => places[head] ?? words(head)) : heads } : {}), entries: Array.isArray(value) && heads ? value.map(row => rowOf(row, heads)) : Array.isArray(value) ? value.map(each => entryOf(each))
          : Object.entries(value as object).map(([key, each]) => heads ? { name: key, cells: (each as ReadonlyArray<unknown>).map(say) } : entryOf(each, key)) });
      }
    }
    // Their names say it all.
    const rules = ["rules.ts", `${area}.ts`].flatMap(file => existsSync(at(file)) ? [...readFileSync(at(file), "utf8").matchAll(/^ {2,4}"(.+?)": \(/gm)].map(([, name]) => ({ name: name! })) : []);
    if (rules.length) sections.push({ title: "Rules, that hold in every case", entries: rules });
  }
  return found;
};
/** The files as they were at `commit`. Undefined when there were none. */
const sectionsAt = async (commit: string) => {
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", commit, "--", folder], { cwd: root, encoding: "utf8" }).split("\n").filter(file => file.endsWith(".ts"));
  if (!files.length) return undefined;
  // Beside ours: a typed scene imports what is installed there.
  const copy = mkdtempSync(join(root, "apps/effect-ci/.domain-"));
  try {
    writeFileSync(join(copy, "package.json"), '{"type":"module"}');
    for (const file of files) { const to = join(copy, file.slice(folder.length + 1)); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, execFileSync("git", ["show", `${commit}:${file}`], { cwd: root })); }
    return await sectionsOf(copy);
  } finally { rmSync(copy, { recursive: true, force: true }); }
};

// ── What is different ──
interface Change { readonly area: Area; readonly title: string; readonly columns?: ReadonlyArray<string>; readonly before?: Entry; readonly after?: Entry }
const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
const changesOf = (before: Awaited<ReturnType<typeof sectionsOf>>, after: Awaited<ReturnType<typeof sectionsOf>>): ReadonlyArray<Change> => (Object.keys(areas) as Area[]).flatMap(area => {
  const titles = [...new Set([...after[area]!, ...before[area] ?? []].map(({ title }) => title))];
  return titles.flatMap(title => {
    const [was, is] = [before, after].map(all => all[area]?.find(section => section.title === title)), columns = is?.columns ?? was?.columns, here = { area, title, ...(columns ? { columns } : {}) };
    const gone = (was?.entries ?? []).filter(({ name }) => !is?.entries.some(entry => entry.name === name)), taken = new Set<Entry>();
    const now = (is?.entries ?? []).flatMap((entry): Change[] => {
      const old = was?.entries.find(({ name }) => name === entry.name) ?? gone.find(each => !taken.has(each) && each.happens && entry.happens && same(each.happens.map(([what]) => what), entry.happens.map(([what]) => what)));
      if (old) taken.add(old);
      return same(old, entry) ? [] : [{ ...here, after: entry, ...(old ? { before: old } : {}) }];
    });
    return [...now, ...gone.filter(entry => !taken.has(entry)).map(entry => ({ ...here, before: entry }))];
  });
});

// ── How a scene is drawn: like `git log --graph`, one lane for each push, and main or what is live on the left ──
const escape = (text: string) => text.replace(/[&<>"]/g, sign => `&#${sign.charCodeAt(0)};`);
type Mark = "goes" | "waits" | "lands" | "ends" | "stops" | undefined;
/** What a line says of a lane. The first that fits. Words that aren't here are only not drawn. */
const says: Readonly<Partial<Record<string, ReadonlyArray<readonly [RegExp, Mark]>>>> = {
  landing: [[/^(?:PushToMain|PushAroundTheHost|LeftMain) (login|search|prices|the fix)/, "goes"], [/^Landed (login|search|prices|the fix)/, "lands"], [/^(?:Refused|StopChecks) (login|search|prices|the fix)/, "stops"],
    [/^FinishChecks (login|search|prices|the fix), failed/, "stops"], [/^(?:FinishChecks|AskAPerson|SayYes) (login|search|prices|the fix)/, "waits"]],
  shipping: [[/^DeployStarts commit: (Ada|Bob|Cid)$/, "goes"], [/^DeployWaits commit: (Ada|Bob|Cid)$/, "waits"], [/^EndDeploy commit: (Ada|Bob|Cid), how: passes$/, "lands"], [/^DeployIsntNeeded commit: (Ada|Bob|Cid)$/, "ends"],
    [/^(?:DeployIsStopped|DeployNeverStarts|EndDeploy) commit: (Ada|Bob|Cid)/, "stops"], [/^Land commit: (Ada|Bob|Cid)/, "waits"]],
  reuse: [[/^Started app: (v\d(?:, readme: new)?)$/, "goes"], [/^Waits app: (v\d(?:, readme: new)?), for/, "waits"], [/^(?:TookItsPass|TookAnEarlierPass) app: (v\d(?:, readme: new)?)$/, "ends"], [/^Stopped app: (v\d(?:, readme: new)?)$/, "stops"],
    [/^FinishCheck app: (v\d(?:, readme: new)?), passed$/, "ends"], [/^FinishCheck app: (v\d(?:, readme: new)?), failed$/, "stops"], [/^StopCheck app: (v\d(?:, readme: new)?)$/, "stops"], [/^PushMeanwhile .*app: (v\d(?:, readme: new)?)(?:, host hears: later)?$/, "goes"]],
};
/** `least`: a row with one line. */
const step = 26, least = 30, y = least / 2;
const lanes = (area: Area, happens: ReadonlyArray<Line>): ReadonlyArray<string> => {
  const known = says[area], mark = (text: string) => { for (const [pattern, what] of known ?? []) { const lane = pattern.exec(text)?.[1]; if (lane) return [lane, what] as const; } return undefined; };
  const texts = happens, names = [...new Set(texts.flat().flatMap(text => mark(text)?.[0] ?? []))];
  // Where nothing goes on beside anything else there is nothing to draw.
  if (!names.length || area === "reuse" && !happens.some(([what]) => /^(?:Push|Land)Meanwhile /.test(what))) return [];
  const trunk = area !== "reuse", x = (name: string) => 10 + step * (names.indexOf(name) + (trunk ? 1 : 0)), state = new Map<string, Mark>(), wide = step * (names.length + (trunk ? 1 : 0)) - 6;
  return texts.map(line => {
    const high = Math.max(least, 21 * (line.length - 1) + 8), before = new Map(state), marks = new Map<string, Mark[]>();
    for (const text of line) { const found = mark(text); if (found) { state.set(...found); marks.set(found[0], [...marks.get(found[0]) ?? [], found[1]]); } }
    const drawn = names.map(name => {
      const at = x(name), was = before.get(name), is = state.get(name), live = (what: Mark) => what === "goes" || what === "waits", now = marks.get(name)?.at(-1);
      const piece = (what: Mark, from: number, to: number) => live(what) ? `<path d="M${at} ${from}V${to}"${what === "waits" ? ' stroke-dasharray="2 4"' : ""}/>` : "";
      const end = now === "lands" ? `<path class="hot" d="M${at} ${y - 6}C${at} ${y + 6} ${at - 6} ${y} ${10} ${y}"/><circle class="hot full" cx="10" cy="${y}" r="5"/>`
        : now === "ends" ? `<circle class="full" cx="${at}" cy="${y}" r="4.5"/>` : now === "stops" ? `<path d="M${at - 4.5} ${y - 4.5}l9 9m0-9l-9 9"/>` : now ? `<circle class="${now === "goes" ? "full" : "open"}" cx="${at}" cy="${y}" r="3.5"/>` : "";
      return piece(was, 0, now === "lands" ? y - 6 : y) + piece(is, y, high) + end;
    });
    return `<svg width="${wide}" height="${high}" viewBox="0 0 ${wide} ${high}" aria-hidden="true">${trunk ? `<path class="hot" d="M10 0V${high}"/>` : ""}${drawn.join("")}</svg>`;
  });
};

const chip = (text: string) => `<span class="${/^(runs|asks|it asks|Asked|Ran$|Started )/.test(text) ? "does" : ""}">${escape(text)}</span>`;
const drawScene = (area: Area, { happens = [], more }: Entry, old?: Entry) => {
  const graph = lanes(area, happens), rows = happens.map(([what, ...then], at) => {
    const was = old?.happens?.[at]?.slice(1), changed = was && !same(was, then);
    return `<li>${graph[at] ?? ""}<span class="what">${escape(what)}</span><span class="then">${changed ? `<del>${was.map(escape).join("<br>") || "nothing"}</del>` : ""}${changed ? `<ins>${then.map(escape).join("<br>") || "nothing"}</ins>` : then.map(chip).join("<br>")}</span></li>`;
  });
  return `${more ? `<p>${escape(more)}</p>` : ""}<ol class="scene">${rows.join("")}</ol>`;
};
const drawChange = ({ area, title, columns, before, after }: Change) => {
  const entry = (after ?? before)!, renamed = before && after && before.name !== after.name, lined = before?.happens && after?.happens && same(before.happens.map(([what]) => what), after.happens.map(([what]) => what));
  const label = !before ? "new" : !after ? "gone" : "changed", cells = (one: Entry) => one.cells?.map((cell, at) => `<li>${columns ? `<span class="what">${escape(columns[at]!)}</span>` : ""}<span class="then">${before && after && before.cells?.[at] !== after.cells?.[at] && one === after ? `<del>${escape(before.cells?.[at] ?? "nothing")}</del><ins>${escape(cell)}</ins>` : escape(cell)}</span></li>`);
  const body = lined ? drawScene(area, after!, before) : before?.happens && after?.happens ? `<div class="two"><div><p>Before</p>${drawScene(area, before)}</div><div><p>After</p>${drawScene(area, after)}</div></div>`
    : entry.happens ? drawScene(area, entry) : entry.cells ? `<ol class="scene">${cells(entry)!.join("")}</ol>` : "";
  return `<article class="${label}"><h3><small>${area} · ${escape(title)} · ${label}</small>${renamed ? `<del>${escape(before.name)}</del> ` : ""}${escape(entry.name)}</h3>${body}</article>`;
};
const drawSection = (area: Area, { title, columns, entries }: Section) => {
  const rows = entries.filter(({ happens }) => !happens), scenes = entries.filter(({ happens }) => happens);
  return `<h3 class="part">${escape(title)}</h3>${scenes.map(entry => `<details open><summary>${escape(entry.name)}</summary>${drawScene(area, entry)}</details>`).join("")}${rows.length ? `<div class="wide"><table>${columns ? `<tr><th></th>${columns.map(name => `<th>${escape(name)}</th>`).join("")}</tr>` : ""}${
    rows.map(({ name, cells = [] }) => `<tr><td>${escape(name)}</td>${cells.map(cell => `<td>${chip(cell)}</td>`).join("")}</tr>`).join("")}</table></div>` : ""}`;
};

const count = (sections: ReadonlyArray<Section>) => sections.reduce((sum, { entries }) => sum + entries.length, 0);
const [base, summary] = process.argv.slice(2), now = await sectionsOf(join(root, folder)), was = base ? await sectionsAt(base) : undefined, changes = was ? changesOf(was, now) : [];
const top = !base ? "" : !was ? "<h1>What the host decides, written down for the first time</h1><p>The orange line is main, or what is live. Dashed: it waits.</p>"
  : `<h1>${changes.length ? `${changes.length} ${changes.length === 1 ? "thing" : "things"} the host decides ${changes.length === 1 ? "changes" : "change"} here` : "Nothing the host decides changes here"}</h1>${changes.map(drawChange).join("")}<h1 class="all">Everything it decides</h1>`;
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>What the host decides</title><meta name="viewport" content="width=device-width"><style>
:root{color-scheme:light dark;--back:light-dark(#fff,#0c0c0c);--text:light-dark(#1f1f1f,#f2f2f2);--quiet:light-dark(#686870,#9a9aa2);--line:light-dark(#dedee2,#2e2e33);--soft:light-dark(#f6f6f7,#161618);--hot:#f6821f;--hot-text:light-dark(#b85300,#ff9d4d)}
*{box-sizing:border-box}body{margin:0 auto;padding:32px 20px 80px;max-width:900px;background:var(--back);color:var(--text);font:14px/1.5 system-ui,sans-serif}
h1{font-size:22px;line-height:1.25;margin:0 0 16px}h1.all{margin-top:56px}h2{font-size:17px;margin:0;display:inline}h3{font-size:14px;margin:0 0 10px}h3 small{display:block;color:var(--quiet);font-weight:400;font-size:12px}h3.part{margin:22px 0 8px;color:var(--quiet);font-weight:500}
p{color:var(--quiet);margin:0 0 12px}article{border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:0 0 12px}article.gone h3{color:var(--quiet);text-decoration:line-through}article.gone small{text-decoration:none;display:block}
section>details{border-top:1px solid var(--line)}section>details>summary{padding:14px 0;cursor:pointer}section>details>summary span{color:var(--quiet);margin-left:10px}details details{padding:1px 0}details details>summary{cursor:pointer;padding:5px 0}details details .scene{margin:4px 0 16px 14px}
.scene{list-style:none;margin:0;padding:0;overflow-x:auto}.scene li{display:flex;align-items:stretch;min-height:30px}.scene svg{flex:none;margin-right:12px;align-self:flex-start}.scene span{padding:4px 0}.what{flex:1 1 50%;min-width:210px}.then{flex:1 1 50%;min-width:160px;color:var(--quiet)}.then span{padding:0}.scene svg~span{white-space:nowrap}
.does{color:var(--hot-text);font-weight:600}svg path{fill:none;stroke:var(--quiet);stroke-width:2}svg circle{stroke:var(--quiet);stroke-width:2;fill:var(--back)}svg .full{fill:var(--quiet)}svg .hot{stroke:var(--hot)}svg .hot.full{fill:var(--hot)}
del{display:block;color:var(--quiet)}h3 del{display:inline;font-weight:400}ins{display:block;text-decoration:none;color:var(--hot-text);font-weight:600}.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px}
.wide{overflow-x:auto}table{border-collapse:collapse;width:100%}td,th{text-align:left;vertical-align:top;padding:7px 14px 7px 0;border-top:1px solid var(--line);font-weight:400}th{color:var(--quiet);font-size:12px;vertical-align:bottom;border:0}td+td{color:var(--quiet);white-space:pre-line}
:focus-visible{outline:2px solid var(--hot);outline-offset:2px}</style></head><body>${top}${
  (Object.keys(areas) as Area[]).map((area, at) => `<section><details${at === 0 && !changes.length ? " open" : ""}><summary><h2>${words(area)}</h2><span>${areas[area]}</span></summary>${now[area]!.map(section => drawSection(area, section)).join("")}</details></section>`).join("")}</body></html>\n`;
process.stdout.write(page);
if (summary) appendFileSync(summary, !was ? `${Object.values(now).reduce((sum, sections) => sum + count(sections), 0)} things the host decides, written down for the first time.\n`
  : changes.length ? `### What the host decides differently\n\n${changes.map(({ area, before, after }) => `- **${area}**, ${!before ? "new" : !after ? "gone" : "changed"}: ${(after ?? before)!.name}`).join("\n")}\n` : "Nothing the host decides changes here.\n");
