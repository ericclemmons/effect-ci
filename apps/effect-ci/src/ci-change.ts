// A commit waiting in a protected branch's merge queue that changes the CI definition
// waits for a person before it lands. The commit's own CI still runs (a pull request must
// be able to fix CI), but it can no longer remove or weaken the checks that gate it
// without someone else saying yes: an agent told to "make CI green" that deletes the
// failing check stops here.

/** What changed in the CI definition, and what the person approving it reads. */
export interface CiChange {
  /** The branch it waits to land on. */
  readonly base: string;
  /** The CI-definition files the commit changed, relative to the repository. */
  readonly paths: ReadonlyArray<string>;
  /** Checks the base ran that the commit's plan no longer has, and the other way round. Undefined: the base's plan is unknown. */
  readonly removed?: ReadonlyArray<string>;
  readonly added?: ReadonlyArray<string>;
  /** Who pushed it, as the host's sign-in names them. They can't approve it. */
  readonly pushedBy?: string;
}

const under = (root: string, path: string) => root === "." ? path : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : undefined;

/**
 * The CI definition's files among `changed`: anything under the project's `.agents/`,
 * and, when the project has no authored `.agents/ci.ts` (CI runs its package scripts),
 * its `package.json`.
 */
export const ciDefinitionPaths = (changed: ReadonlyArray<string>, root: string, inferred: boolean): ReadonlyArray<string> =>
  changed.filter(path => {
    const inProject = under(root, path);
    return inProject !== undefined && (inProject.startsWith(".agents/") || (inferred && inProject === "package.json"));
  });

/** The host's own plan nodes, which are not the project's checks. */
const hostNodes = new Set(["checkout", "project workflow", "planned checks"]);

/** Checks removed and added between the base's plan and the commit's. */
export const planDiff = (base: ReadonlyArray<string>, candidate: ReadonlyArray<string>) => {
  const [before, after] = [new Set(base.filter(id => !hostNodes.has(id))), new Set(candidate.filter(id => !hostNodes.has(id)))];
  return { removed: [...before].filter(id => !after.has(id)).sort(), added: [...after].filter(id => !before.has(id)).sort() };
};

/** The approval request: title and the summary the push prompt, the route and Slack show. */
export const ciChangeRequest = (change: CiChange) => ({
  id: "ci-change",
  title: `CI changed: land on ${change.base}?`,
  summary: [
    ...change.paths.slice(0, 20).map(path => `changed: ${path}`),
    ...(change.paths.length > 20 ? [`… and ${change.paths.length - 20} more`] : []),
    ...change.removed === undefined ? ["checks: the base's plan is unknown"] : [
      ...change.removed.map(id => `removed check: ${id}`),
      ...(change.added ?? []).map(id => `added check: ${id}`),
      ...(change.removed.length + (change.added?.length ?? 0) === 0 ? ["checks: same as the base"] : []),
    ],
    `Approve as someone other than ${change.pushedBy ?? "the pusher"}.`,
  ].join("\n"),
  approveLabel: "Land it",
  rejectLabel: "Refuse",
});

const same = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();

/** Why an approval doesn't count, or undefined when it does. (A rejection already failed the run.) */
export const approverProblem = (change: CiChange, answer: { readonly actor?: string }): string | undefined => {
  if (!answer.actor) return "an approval without a signed-in approver doesn't count";
  if (change.pushedBy && same(answer.actor, change.pushedBy)) return `${answer.actor} pushed this commit and can't approve its CI change`;
  return undefined;
};

