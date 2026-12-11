// Host-issued check receipts. A host run reports the input evidence Vite+ traced for
// each `reuse: true` check that passed, and the host signs a receipt with a key only
// it holds (Worker secret EFFECT_CI_RECEIPT_KEY), binding repository, check, evidence
// digest and the run. A later run on this host hands only receipts it signed for its
// own runs, verified here, to the CLI in its container, which reuses the check when
// that checkout still has every input the evidence names. A developer's or agent's
// machine never produces a receipt: only the host's own runs do.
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
const store = (exports: unknown) => (exports as { CheckReceipts: ReceiptStore }).CheckReceipts.getByName("receipts-v1");

const isSubject = (value: unknown): value is Omit<ReceiptSubject, "repo"> => {
  const subject = value as Record<string, unknown> | undefined;
  return !!subject && subject.scope === "inputs" &&
    ["workflowId", "stepId", "task", "command"].every(field => typeof subject[field] === "string" && (subject[field] as string).length <= 4096);
};

const isEvidence = (value: unknown): value is InputEvidence => {
  const evidence = value as Record<string, unknown> | undefined;
  return !!evidence && typeof evidence.root === "string" && !!evidence.inputs && typeof evidence.inputs === "object" &&
    !!evidence.env && typeof evidence.env === "object";
};

/**
 * Receipts for a host run's own passing `reuse: true` checks. The run's container
 * reports one `{ subject, evidence }` line per check that ran and passed (the CLI's
 * EFFECT_CI_HOST_EVIDENCE); the host signs each as `host-run:<run>`. A later run of
 * the same files, on any ref, replays those checks instead of running them, and
 * steps that are not checks (a deploy on main) still run. Returns the receipts signed.
 */
export const issueHostReceipts = async (environment: ReceiptEnvironment, exports: unknown,
  parameters: { readonly repository: string }, instanceId: string, report: string): Promise<number> => {
  const repo = artifactsRepoName(parameters.repository, environment.EFFECT_CI_ARTIFACTS_NAMESPACE);
  if (!repo || !environment.EFFECT_CI_RECEIPT_KEY || report.length > 16 * maximumBody) return 0;
  let signed = 0;
  for (const line of report.split("\n").slice(0, 200)) {
    let input: { subject?: unknown; evidence?: unknown };
    try { input = JSON.parse(line); } catch { continue; }
    if (!isSubject(input.subject) || !isEvidence(input.evidence)) continue;
    const { subject } = input;
    const bound: ReceiptSubject = { repo, workflowId: subject.workflowId, stepId: subject.stepId, task: subject.task,
      command: subject.command, scope: "inputs" };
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
  parameters: { readonly repository: string }): Promise<ReadonlyArray<TrustedEvidence>> => {
  const repo = artifactsRepoName(parameters.repository, environment.EFFECT_CI_ARTIFACTS_NAMESPACE);
  if (!repo || !environment.EFFECT_CI_RECEIPT_KEY) return [];
  const trusted: TrustedEvidence[] = [];
  for (const receipt of await store(exports).forRepository(repo)) {
    const subject = receipt.claim?.subject;
    if (subject?.repo !== repo || !receipt.claim.agent?.startsWith("host-run:") || !await verifyReceipt(environment, subject, receipt)) continue;
    const { repo: _, ...check } = subject;
    trusted.push({ subject: check, evidence: receipt.evidence, agent: receipt.claim.agent, issuedAt: receipt.claim.issuedAt });
  }
  return trusted;
};
