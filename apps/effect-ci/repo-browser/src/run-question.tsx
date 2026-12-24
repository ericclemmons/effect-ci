import { useEffect, useState } from "react";
import { answerLine, type RunQuestion, type RunView } from "../../src/run-view";

/** What the run asks a person, at the top of its page: the question, its summary, and how to answer.
 * `RunView.questions` has every question of the run, from its events; one with `answeredAt` was answered. */
export function Question({ id, view, question, titled }: { id: string; view: RunView; question: RunQuestion; /** The page's headline has its title. */ titled: boolean }) {
  const [command, setCommand] = useState("");
  const open = question.answeredAt === undefined;
  useEffect(() => { void answerLine(id, view, question).then(setCommand); }, [id, view.commit, view.branch, view.queue, question.requestId]);
  return (
    <section className="run-question" data-effect-ci="question" data-open={open}>
      {!titled && <b>{question.title}</b>}
      {question.summary && <p>{question.summary}</p>}
      {open ? <code>{command}</code> : <span className="run-mute">Answered</span>}
    </section>
  );
}
