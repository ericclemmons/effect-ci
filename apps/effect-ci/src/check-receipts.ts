// Host-issued check receipts. A host run reports the input evidence Vite+ traced for
// each check that passed, and the host signs a receipt with a key only
// it holds (Worker secret EFFECT_CI_RECEIPT_KEY), binding repository, check, evidence
// digest, the run, and the run's namespace. A later run on this host hands only receipts it
// signed for its own runs, verified here, to the CLI in its container, which reuses the check
// when that checkout still has every input the evidence names. A developer's or agent's
// machine never produces a receipt: only the host's own runs do.
//
// The evidence comes from the run's own container, where the project's code runs beside the
// CLI that reports it, so a run can forge it. Receipts are therefore namespaced: a run signs
// only into its own branch's namespace and reads its own and the default branch's. A branch
// can fool only itself; the default branch's namespace holds only what landed there (see
// ReuseNamespaces). A receipt also names the image its check ran in, by content (run-image.ts):
// it counts only for a run in the same one. Across branches, reuse is by identical commit instead (the run index).
import {
  canonical, type CheckReceipt, type InputEvidence, type ReceiptClaim, type ReceiptSubject, type TrustedEvidence,
} from "@effect-ci/ci/input-evidence-match";

export interface ReceiptEnvironment {
  /** Ed25519 private key as a JWK (JSON). deploy.ts generates it once. */
  readonly EFFECT_CI_RECEIPT_KEY?: string;
  readonly EFFECT_CI_ARTIFACTS_NAMESPACE?: string;
  readonly ARTIFACTS?: Artifacts;
}

const maximumBody = 2 * 1024 * 1024;

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), character => character.charCodeAt(0));
const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");

export const subjectKey = (subject: ReceiptSubject) => sha256(canonical(subject));

const receiptKeys = async (environment: ReceiptEnvironment) => {
  if (!environment.EFFECT_CI_RECEIPT_KEY) return undefined;
  const jwk = JSON.parse(environment.EFFECT_CI_RECEIPT_KEY) as JsonWebKey;
  return {
    privateKey: await crypto.subtle.importKey("jwk", jwk, "Ed25519", false, ["sign"]),
    publicKey: await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x } as JsonWebKey, "Ed25519", false, ["verify"]),
  };
};

export const signReceipt = async (environment: ReceiptEnvironment, subject: ReceiptSubject,
  evidence: InputEvidence, agent: string, now = new Date()): Promise<CheckReceipt> => {
  const keys = await receiptKeys(environment);
  if (!keys) throw new Error("EFFECT_CI_RECEIPT_KEY is not set");
  const claim: ReceiptClaim = { version: 1, subject, evidence: await sha256(canonical(evidence)), agent, issuedAt: now.toISOString() };
  const signature = await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(canonical(claim)));
  return { claim, signature: base64url(signature), evidence };
};

/** Only receipts this host signed, for exactly this subject and evidence. */
export const verifyReceipt = async (environment: ReceiptEnvironment, subject: ReceiptSubject, receipt: CheckReceipt) => {
  const keys = await receiptKeys(environment);
  if (!keys || receipt.claim?.version !== 1 || canonical(receipt.claim.subject) !== canonical(subject)) return false;
  if (receipt.claim.evidence !== await sha256(canonical(receipt.evidence))) return false;
  try {
    return await crypto.subtle.verify("Ed25519", keys.publicKey, fromBase64url(receipt.signature),
      new TextEncoder().encode(canonical(receipt.claim)));
  } catch {
    return false;
  }
};

type ReceiptStore = { getByName(name: string): {
  forRepository(repo: string): Promise<ReadonlyArray<CheckReceipt>>
  add(repo: string, key: string, receipt: CheckReceipt): Promise<void>
} };
const store = (exports: unknown) => (exports as { Host: ReceiptStore }).Host.getByName("host");

const isSubject = (value: unknown): value is Omit<ReceiptSubject, "repo"> => {
  const subject = value as Record<string, unknown> | undefined;
  return !!subject && subject.scope === "inputs" &&
    ["workflowId", "stepId", "task", "command"].every(field => typeof subject[field] === "string" && (subject[field] as string).length <= 4096);
};

const isEvidence = (value: unknown): value is InputEvidence => {
  const evidence = value as Record<string, unknown> | undefined;
  return !!evidence && typeof evidence.root === "string" && !!evidence.inputs && typeof evidence.inputs === "object" &&
    // An older CLI, which names no set variables, reports hashes of values and of untracked files: never stored.
    Array.isArray(evidence.set) && evidence.set.every(name => typeof name === "string") &&
    !!evidence.env && typeof evidence.env === "object" && Object.values(evidence.env).every(value => value === null);
};

/** Where a run's receipts go and come from: `own` is undefined for a run that writes none. */
export interface ReuseNamespaces {
  readonly own?: string;
  readonly reads: ReadonlyArray<string>;
}

/** A queue candidate's namespace: what its run proved, kept apart until it lands on `branch`. */
export const queueNamespace = (revision: string, branch = "main") => `queue:${branch}:${revision}`;

/**
 * Receipts count for one commit: its queue run for the default branch writes them (another branch's may ask for less), and the default branch's run of that
 * commit, once the host landed it (`landed`), reads them. Never across commits: after a commit and
 * its revert, the older receipt matches again, and would skip the deploy that takes the commit back.
 * A run's own container can forge what it reports, so no other run writes or reads any.
 */
export const reuseNamespacesOf = (parameters: {
  readonly trigger?: string; readonly ref?: string; readonly revision?: string; readonly queue?: unknown;
}, main: string | undefined, landed: boolean): ReuseNamespaces => {
  if (!main || !parameters.revision) return { reads: [] };
  if (parameters.trigger === "remote" && parameters.queue) return { own: queueNamespace(parameters.revision, (parameters.queue as { readonly base?: string }).base), reads: [] };
  return { reads: parameters.ref === main && landed ? [queueNamespace(parameters.revision, main.slice("refs/heads/".length))] : [] };
};

/** Whether this run's passing checks become receipts at all: its evidence is of no use to anyone else. */
export const signsReceipts = (parameters: Parameters<typeof reuseNamespacesOf>[0]): boolean =>
  reuseNamespacesOf(parameters, "refs/heads/main", false).own !== undefined;

/**
 * Receipts for a host run's own passing steps. The run's container
 * reports one `{ subject, evidence }` line per reusable step that ran and passed (the CLI's
 * EFFECT_CI_HOST_EVIDENCE); the host signs each as `host-run:<run>`. The run
 * that may read them (reuseNamespacesOf) replays those steps instead of running them. Side effects
 * (a deploy on main) report nothing and still run. Returns the receipts signed.
 */
export const issueHostReceipts = async (environment: ReceiptEnvironment, exports: unknown,
  parameters: { readonly repository: string }, instanceId: string, report: string, namespace: string | undefined, image: string): Promise<number> => {
  const repo = artifactsRepoName(parameters.repository, environment.EFFECT_CI_ARTIFACTS_NAMESPACE);
  if (!repo || !namespace || !environment.EFFECT_CI_RECEIPT_KEY || report.length > 16 * maximumBody) return 0;
  let signed = 0;
  for (const line of report.split("\n").slice(0, 200)) {
    let input: { subject?: unknown; evidence?: unknown };
    try { input = JSON.parse(line); } catch { continue; }
    if (!isSubject(input.subject) || !isEvidence(input.evidence)) continue;
    const { subject } = input;
    const bound: ReceiptSubject = { repo, workflowId: subject.workflowId, stepId: subject.stepId, task: subject.task,
      command: subject.command, scope: "inputs", namespace, image };
    await store(exports).add(repo, await subjectKey(bound), await signReceipt(environment, bound, input.evidence, `host-run:${instanceId}`));
    signed++;
  }
  return signed;
};

/** The Artifacts repository name of a run's remote, as `effect-ci push` named it. */
export const artifactsRepoName = (repository: string, namespace: string | undefined): string | undefined => {
  try {
    const [, ns, name] = new URL(repository).pathname.match(/^\/git\/([^/]+)\/(.+)\.git$/) ?? [];
    return name && ns === namespace ? name : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Host-side reuse: the evidence of every receipt this host signed for its own runs of
 * the run's repository, verified here, where the key is. Receipts an older host
 * issued for an agent's pass are never trusted. The run's container gets only this
 * list (see standalone-program.ts), never a receipt or the key.
 */
export const trustedEvidence = async (environment: ReceiptEnvironment, exports: unknown,
  parameters: { readonly repository: string }, namespaces: ReuseNamespaces, image: string): Promise<ReadonlyArray<TrustedEvidence>> => {
  const repo = artifactsRepoName(parameters.repository, environment.EFFECT_CI_ARTIFACTS_NAMESPACE);
  if (!repo || !environment.EFFECT_CI_RECEIPT_KEY || !namespaces.reads.length) return [];
  const trusted: TrustedEvidence[] = [];
  for (const receipt of await store(exports).forRepository(repo)) {
    const subject = receipt.claim?.subject;
    // A receipt from before namespaces or images has none, and counts nowhere.
    if (subject?.repo !== repo || subject.image !== image || !subject.namespace || !namespaces.reads.includes(subject.namespace) ||
      !isEvidence(receipt.evidence) || !receipt.claim.agent?.startsWith("host-run:") || !await verifyReceipt(environment, subject, receipt)) continue;
    const { repo: _, namespace: __, image: ___, ...check } = subject;
    trusted.push({ subject: check, evidence: receipt.evidence, agent: receipt.claim.agent, issuedAt: receipt.claim.issuedAt });
  }
  return trusted;
};
