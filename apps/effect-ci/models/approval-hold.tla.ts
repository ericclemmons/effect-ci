// A step that asked for an approval keeps its Container for a minute (../src/standalone-program.ts
// runGoalsHolding, packages/github-cloudflare approvalHandler, packages/cloudflare WorkspaceContainer.holds).
//  Workflow: asks under a request id, waits a minute, then saves the Container, stops it and waits on for the
//            same id. Before an answer counts, and before the save, it looks whether that Container is still there.
//  Answers:  carry the id of the question they were given for. Workflows keeps one sent while nobody waits.
// Faults: the Container stops at any time while it is kept, and an answer comes at any time.

type Wf = "held" | "saved" | "went-on" | "failed";
type Machine = "asked" | "gone" | "stored"; // the Container of the open question, or its save

/** The step starts over with a new question; an answer to the lost one stays with that one. */
const newQuestion = true;
/** The Workflow looks at the Container before a quick yes counts. */
const looks = true;
const maxLost = 2;

let wf: Wf = "held";
let machine: Machine = "asked";
let question = 1; // the open question's id
let answered1 = false; // a yes, given for question 1, 2 or 3
let answered2 = false;
let answered3 = false;
let givenToThisOne = false; // someone said yes since the open Container asked
let wentOnWithout = false; // it went on without what it did before it asked

const yes = () => question === 1 ? answered1 : question === 2 ? answered2 : answered3;

export const approve = () => {
  if (wf !== "held" && wf !== "saved") return;
  givenToThisOne = true;
  if (question === 1) answered1 = true;
  if (question === 2) answered2 = true;
  if (question === 3) answered3 = true;
};
export const containerStops = () => { if (wf === "held" && machine === "asked") machine = "gone"; };

const startsOver = () => {
  if (question > maxLost) { wf = "failed"; return; }
  if (newQuestion) question = question + 1;
  machine = "asked";
  givenToThisOne = false;
};
export const quickAnswer = () => {
  if (wf !== "held" || !yes()) return;
  if (looks && machine === "gone") { startsOver(); return; }
  wentOnWithout = machine === "gone";
  wf = "went-on";
};
export const minuteEnds = () => {
  if (wf !== "held") return;
  if (machine === "gone") { startsOver(); return; }
  machine = "stored";
  wf = "saved";
};
export const lateAnswer = () => {
  if (wf !== "saved" || !yes()) return;
  wf = "went-on";
};

/** Only a yes given to the Container that goes on counts: none is carried over from a lost one. */
export const onlyItsOwnAnswer = () => wf !== "went-on" || givenToThisOne;
/** It goes on in the Container that asked, or in its save, never in an empty one. */
export const goesOnWhereItAsked = () => !wentOnWithout;
