import { ArtifactsProvider, useCommit } from "@cloudflare/artifacts/react";
import { useEffect, useState, type CSSProperties } from "react";
import { passedElsewhere, runView, type RunView, type StepView } from "../../src/run-view";
import { useCommitChecks } from "./checks";
import { useRunEvents, type RunEvents } from "./run-events";
import { Question } from "./run-question";
import { ago, duration } from "./time";

// /runs/<id> in a browser: what failed, why, and what each step did when. All of it from the run's own events, as `ci profile` reads them.
// Everything a repository wrote (names, messages, output) is text here: React escapes it.

const marks: Record<RunView["state"], string> = { passed: "✓", failed: "✗", running: "◐", starting: "◐", waiting: "⏸\ufe0e", superseded: "↷", stopped: "■" };
const stepMarks: Partial<Record<StepView["status"], string>> = { ran: "✓ ", failed: "✗ " };

/** The run in Cloudflare's dashboard, as the host writes it into the page (repo-browser.ts). */
const dashboard = (id: string) => {
  const template = document.querySelector<HTMLMetaElement>('meta[name="effect-ci-details"]')?.content ?? "";
  return template.startsWith("https://dash.cloudflare.com/") ? template.replaceAll("{id}", encodeURIComponent(id)) : undefined;
};
const repoHref = (repo: string, more = "") => `/repos?repo=${encodeURIComponent(repo)}&tab=commits${more}`;

/** The host's release, as it writes it into the page: a question of another one is closed. */
const release = () => document.querySelector<HTMLMetaElement>('meta[name="effect-ci-release"]')?.content || undefined;

/** The first line of the commit's message: one read of Artifacts. */
function CommitTitle({ namespace, repo, commit }: { namespace: string; repo: string; commit: string }) {
  const { data } = useCommit({ namespace, repo, hash: commit });
  return data ? <b>{data.message.split("\n")[0]}</b> : null;
}

/** Whole seconds, minutes or hours, five or so of them. */
const ticks = (total: number) => {
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21600].find(step => total / 1000 / step <= 6) ?? 86400;
  return Array.from({ length: Math.floor(total / 1000 / step) + 1 }, (_, index) => index * step).filter((at, index) => !index || at * 1000 <= total * 0.98);
};
const tick = (at: number) => at === 0 ? "0 s" : at < 60 ? `${at}` : at < 3600 ? `${at % 60 ? (at / 60).toFixed(1) : at / 60} min` : `${at / 3600} h`;

/** ⚡ in the logo's orange: a phone draws the character its own way. */
const Bolt = () => <svg className="run-bolt" viewBox="0 0 12 16" aria-hidden><path d="M7.5 0 0 9h4.5L3 16l9-10H7z" /></svg>;

function Bar({ from, total, start, end, kind }: { from: number; total: number; start: number; end: number; kind?: "failed" | "live" | "waiting" | "host" | undefined }) {
  const style: CSSProperties = { left: `${(start - from) / total * 100}%`, width: `max(3px, ${(end - start) / total * 100}%)` };
  return <span className="run-bar" data-kind={kind} style={style} />;
}

/** Main's own run doesn't repeat what passed already: those checks, and a link to their run. */
function Before({ id, view, repo, commit }: { id: string; view: RunView; repo: string; commit: string }) {
  const before = passedElsewhere(id, view, useCommitChecks(repo, commit) ?? undefined);
  return before && <li className="run-row run-lead run-before"><span>{before.names}</span><a href={`/runs/${encodeURIComponent(before.run)}`}>✓ passed in their own run</a></li>;
}

function Step({ step, from, total, until, repo, open, toggle }: { step: StepView; from: number; total: number; until: number; repo: string | undefined; open: boolean; toggle: () => void }) {
  const { start, status } = step, end = step.end ?? until;
  const kind = status === "failed" ? "failed" : status === "running" ? "live" : status === "waiting" ? "waiting" : undefined;
  const took = status === "reused" || status === "skipped" ? status : start === undefined ? status : status === "waiting" ? "⏸\ufe0e" : `${stepMarks[status] ?? ""}${duration(end - start)}${status === "running" ? "…" : ""}`;
  return (
    <li id={`step-${step.id}`} className="run-step" data-open={open} data-status={status}>
      <button type="button" className="run-row" aria-expanded={open} onClick={toggle}>
        <span className="run-name">{step.id}{step.optional && <small> optional</small>}</span>
        <span className="run-track">{start === undefined ? status === "reused" ? <Bolt /> : "" : <Bar {...{ from, total, start, end, kind }} />}</span>
        <span className="run-took">{took}</span>
      </button>
      {step.why && (
        <span className="run-why">
          {status === "ran" || status === "failed" && step.why !== undefined && !step.why.startsWith("rejected") ? "ran: " : ""}{step.why}
          {step.commit && <> {repo ? <a className="run-code" href={repoHref(repo, `&commit=${step.commit}`)}>{step.commit.slice(0, 7)}</a> : step.commit.slice(0, 7)}</>}
        </span>
      )}
      {open && (
        <div className="run-inside">
          {step.machine && <p className="run-mute">on {step.machine}</p>}
          {step.parts.map((part, index) => (
            <div key={index} className="run-row">
              <span className="run-name">{part.code ? <code>{part.name}</code> : part.name}</span>
              <span className="run-track"><Bar {...{ from, total, start: part.start, end: part.end, kind: part.failed ? "failed" : part.waiting ? "waiting" : undefined }} /></span>
              <span className="run-took">{part.failed ? "✗ " : ""}{duration(part.end - part.start)}</span>
            </div>
          ))}
          {step.tasks.length > 0 && <pre className="run-tasks">{step.tasks.join("\n")}</pre>}
          {step.output && (
            <pre className="run-output" data-effect-ci="output">
              {step.output.map((line, index) => index === step.errorAt ? <mark key={index}>{line}{"\n"}</mark> : <span key={index} data-quiet={/^(\$|▸|\s+at |\[ELIFECYCLE\]|Error \[CI_)/.test(line)}>{line}{"\n"}</span>)}
              {!step.output.length && "It printed nothing."}
            </pre>
          )}
          {step.notes.map((note, index) => <p key={index} className="run-mute">⚠ {note}</p>)}
          {status === "ran" && !step.image && <p className="run-mute">A host keeps the output of failed steps only. To see this one's: <code>{step.command}</code></p>}
          {status === "failed" && step.output && <p className="run-mute">Everything it prints: <code>{step.command}</code></p>}
          {(status === "reused" || status === "skipped") && <p className="run-mute">It didn't run here.</p>}
        </div>
      )}
    </li>
  );
}

export function RunPage({ id, namespace }: { id: string; namespace: string }) {
  return <Run {...{ id, namespace }} {...useRunEvents(id)} />;
}

export function Run({ id, namespace, events, missing, ahead, refresh }: { id: string; namespace: string; refresh: () => Promise<void> } & RunEvents) {
  const [now, setNow] = useState(Date.now);
  const view = runView(id, events, now + ahead, window.location.origin, release());
  const { state, title, repo, commit, branch, steps, errors, questions } = view;
  const live = !missing && (view.live || state === "starting");
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [live]);
  useEffect(() => { document.title = missing ? "No such run · Effect CI" : `${marks[state]} ${title}${repo ? ` · ${repo}` : ""}`; }, [missing, state, title, repo]);
  // The link to a step opens it; otherwise the first that failed is open.
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>(() => {
    const linked = /^#step-(.+)$/.exec(window.location.hash)?.[1];
    return linked ? { [decodeURIComponent(linked)]: true } : {};
  });
  const firstFailed = steps.find(step => step.status === "failed" && !step.optional)?.id;
  const isOpen = (step: string) => Object.hasOwn(toggled, step) ? toggled[step]! : step === firstFailed;
  const from = view.start ?? 0, total = Math.max(1000, view.until - from), cloudflare = dashboard(id);
  const waiting = questions.find(({ answeredAt }) => answeredAt === undefined);
  const count = (status: StepView["status"]) => steps.filter(step => step.status === status && !step.image).length;
  const landing = !view.queue ? "" : state === "failed" ? ", refused" : ", in its queue";
  return (
    <div className="run">
      <header className="top">
        <a href="/repos">Effect CI</a>
        {repo && <><span>/</span><a href={repoHref(repo)}>{repo}</a></>}
        {repo && branch && <><span>/</span><a href={repoHref(repo, `&ref=${encodeURIComponent(branch)}`)}>{branch}</a></>}
        {cloudflare && !missing && <a className="run-dashboard" href={cloudflare} target="_blank" rel="noreferrer">Open in Cloudflare ↗</a>}
      </header>
      <main>
        <h1><span aria-hidden>{missing ? "–" : marks[state]}</span> {missing ? "No such run" : title}</h1>
        {missing && <p className="run-mute">{missing}</p>}
        <div className="run-meta">
          {repo && commit && <ArtifactsProvider baseUrl="/api/artifacts" namespace={namespace}><CommitTitle {...{ namespace, repo, commit }} /></ArtifactsProvider>}
          {repo && commit && <span>commit <a className="run-code" href={repoHref(repo, `&commit=${commit}`)}>{commit.slice(0, 7)}</a></span>}
          {branch && <span>{view.queue ? "to" : "on"} <span className="run-code">{branch}</span>{landing}</span>}
          {view.start !== undefined && <span title={new Date(view.start).toLocaleString()}>{ago(view.start, Date.now() + ahead)}</span>}
          {view.newer && repo && <span>now <a className="run-code" href={repoHref(repo, `&commit=${view.newer}`)}>{view.newer.slice(0, 7)}</a></span>}
        </div>
        {questions.map(question => <Question key={question.requestId} {...{ id, view, question, refresh }} titled={question === waiting && state === "waiting"} />)}
        {errors.length > 0 && (
          <section className="run-error" data-effect-ci="error">
            {errors.map(({ steps, where, message, code }, index) => (
              <div key={index}>
                {errors.length > 1 && steps.length > 0 && <span className="run-mute">{steps.join(", ")}: </span>}{where && <b>{where}</b>} {message}
                {code && <pre>{code}</pre>}
              </div>
            ))}
          </section>
        )}
        {steps.length > 0 && (
          <>
            <div className="run-sum"><b>CI {duration(total)}</b><span>{[["ran", count("ran") + count("failed")], ["reused", count("reused")]].flatMap(([what, many]) => many ? [`${what} ${many}`] : []).join(" · ")}</span></div>
            <ol className="run-timeline" data-effect-ci="timeline">
              <li className="run-row run-axis" aria-hidden><span /><span className="run-track">{ticks(total).map(at => <i key={at} style={{ left: `${at * 100_000 / total}%` }}>{tick(at)}</i>)}</span><span /></li>
              {repo && commit && id.startsWith("artifacts-landed-") && <Before {...{ id, view, repo, commit }} />}
              {view.lead && (
                <li className="run-row run-lead">
                  <span>{view.lead.name}</span><span className="run-track"><Bar {...{ from, total, start: from, end: view.lead.end, kind: "host" }} /></span><span className="run-took">{duration(view.lead.end - from)}</span>
                </li>
              )}
              {steps.map(step => <Step key={step.id} {...{ step, from, total, until: view.until, repo }} open={isOpen(step.id)} toggle={() => {
                const next = !isOpen(step.id);
                setToggled(before => ({ ...before, [step.id]: next }));
                window.history.replaceState(null, "", next ? `#step-${encodeURIComponent(step.id)}` : window.location.pathname);
              }} />)}
            </ol>
          </>
        )}
        {!steps.length && live && <p className="run-mute">{state === "starting" ? "Loading…" : "Planning what to run…"}</p>}
      </main>
    </div>
  );
}
