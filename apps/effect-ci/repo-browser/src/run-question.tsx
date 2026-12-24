import { useEffect, useId, useState } from "react";
import { hostUpdated } from "@effect-ci/ci/answer-command";
import { answerLine, type RunQuestion, type RunView } from "../../src/run-view";

/** Who signed in, as the host writes it into the page (repo-browser.ts): empty for anyone who may only look. */
const signedIn = () => document.querySelector<HTMLMetaElement>('meta[name="effect-ci-person"]')?.content ?? "";

/** Sends a person's answer. Undefined once the run has it, else why not. */
const send = async (url: string, decision: "approved" | "rejected"): Promise<string | undefined> => {
  // An expired sign-in answers with a redirect to Access's login.
  const response = await fetch(url, { method: "POST", redirect: "manual", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision }) }).catch(() => undefined);
  if (response?.ok) return undefined;
  if (response?.type === "opaqueredirect" || response?.status === 401) return "Your sign-in ended: reload the page, then answer.";
  return (await response?.text().catch(() => ""))?.trim() || "The host didn't get your answer: try again.";
};

/** Starts the run's commit anew, and goes to that run. Undefined: on its way there, else why not. */
const runAgain = async (id: string): Promise<string | undefined> => {
  const response = await fetch(`/runs/${encodeURIComponent(id)}/again`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => undefined);
  if (response?.ok) { const { run } = await response.json() as { readonly run: string }; window.location.assign(`/runs/${encodeURIComponent(run)}`); return undefined; }
  if (response?.type === "opaqueredirect" || response?.status === 401) return "Your sign-in ended: reload the page, then run it again.";
  return (await response?.text().catch(() => ""))?.trim() || "The host didn't get that: try again.";
};

/** `hostUpdated`, with a button where it says "Run again". */
function Closed({ id, person }: { id: string; person: string }) {
  const [sending, setSending] = useState(false), [failed, setFailed] = useState<string>();
  const [why, then] = hostUpdated.split("Run again");
  const press = async () => {
    setSending(true);
    setFailed(undefined);
    const said = await runAgain(id);
    if (said) { setFailed(said); setSending(false); }
  };
  return <>
    <div className="run-closed">{why}{person ? <button type="button" disabled={sending} onClick={() => void press()}>Run again</button> : <b>Run again</b>}{then}</div>
    {failed && <p role="alert">{failed}</p>}
  </>;
}

/** The command that answers in a terminal. Hovered, focused or tapped, it says what its `9300664.75a80b` stands for. */
function Command({ command }: { command: string }) {
  const tip = useId(), [, commit, code] = /^ci approve (\w+)\.(\w+)/.exec(command) ?? [];
  return (
    <span className="run-command">
      <code tabIndex={0} aria-describedby={tip} onKeyDown={event => { if (event.key === "Escape") event.currentTarget.blur(); }}>{command}</code>
      {code && <span id={tip} role="tooltip"><b>{commit}</b> is the commit, <b>{code}</b> is this question</span>}
    </span>
  );
}

/** What the run asks a person, at the top of its page: the question, its summary, and how to answer.
 * `RunView.questions` has every question of the run, from its events; one with `answeredAt` was answered.
 * An answer takes the buttons' place in a row as high, so the next question's buttons never move under a click meant for this one. */
export function Question({ id, view, question, refresh, titled }: { id: string; view: RunView; question: RunQuestion; /** Reads the run's events again. */ refresh: () => Promise<void>; /** The page's headline has its title. */ titled: boolean }) {
  const [command, setCommand] = useState(""), [sending, setSending] = useState(false), [failed, setFailed] = useState<string>(), [taken, setTaken] = useState<string>();
  const open = question.answeredAt === undefined && !view.over, person = signedIn();
  // A page from before the update hears of it when somebody answers.
  const closed = question.closed || failed === hostUpdated;
  useEffect(() => { void answerLine(id, view, question).then(setCommand); }, [id, view.commit, view.branch, view.queue, question.requestId]);
  const answer = async (decision: "approved" | "rejected") => {
    setSending(true);
    setFailed(undefined);
    const why = await send(question.url, decision);
    if (!why) setTaken(`You ${decision} this; the run ended`);
    // The run's events say who answered, whatever came back: a lost reply doesn't mean a lost answer.
    await refresh();
    if (why) { setFailed(why); setSending(false); }
  };
  return (
    <section className="run-question" data-effect-ci="question" data-open={open}>
      {!titled && <b>{question.title}</b>}
      {question.summary && <p>{question.summary}</p>}
      {closed ? <Closed {...{ id, person }} /> : <div className="run-answer">
        {open && person && <>
          <button type="button" disabled={sending} onClick={() => void answer("approved")}>{question.approveLabel ?? "Approve"}</button>
          <button type="button" disabled={sending} onClick={() => void answer("rejected")}>{question.rejectLabel ?? "Reject"}</button>
        </>}
        {open ? <span className="run-mute">{person && "or "}<Command command={command} /></span>
          : <span>{question.answer ?? (question.answeredAt === undefined ? taken ?? "Nobody answered" : "Answered")}</span>}
      </div>}
      {open && !closed && failed && <p role="alert">{failed}</p>}
    </section>
  );
}
