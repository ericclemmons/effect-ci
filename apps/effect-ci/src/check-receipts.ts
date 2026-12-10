// Host-issued check receipts. An authenticated agent runs a `reuse: true` check in
// its own checkout and submits the input evidence Vite+ traced. The host signs a
// receipt with a key only it holds (Worker secret EFFECT_CI_RECEIPT_KEY), binding
// repository, check, evidence digest and agent identity. A later run on this host
// hands only receipts it signed, verified here, to the CLI in its container, which
// reuses the check when that checkout still has every input the evidence names.
import {
  canonical, type CheckReceipt, type InputEvidence, type ReceiptClaim, type ReceiptSubject, type TrustedEvidence,
} from "@effect-ci/ci/input-evidence-match";

export interface ReceiptEnvironment {
  /** Ed25519 private key as a JWK (JSON). deploy.ts generates it once. */
  readonly EFFECT_CI_RECEIPT_KEY?: string;
  /** Comma-separated identities allowed to submit evidence: emails and
   * `service-token:<client id>`. deploy.ts sets the deployer's email(s) and the
   * agent service token. Unset: no receipts are issued. */
  readonly EFFECT_CI_RECEIPT_IDENTITIES?: string;
  readonly EFFECT_CI_ARTIFACTS_NAMESPACE?: string;
  readonly ARTIFACTS?: Artifacts;
}

const maximumBody = 2 * 1024 * 1024;
const repoName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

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
  const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x } as JsonWebKey;
  return {
    privateKey: await crypto.subtle.importKey("jwk", jwk, "Ed25519", false, ["sign"]),
    publicKey: await crypto.subtle.importKey("jwk", publicJwk, "Ed25519", false, ["verify"]),
    publicJwk,
  };
};

/** Whether an Access identity may submit evidence. Emails compare case-insensitively. */
export const receiptIdentityAllowed = (environment: ReceiptEnvironment, agent: string): boolean =>
  (environment.EFFECT_CI_RECEIPT_IDENTITIES ?? "").split(",").map(entry => entry.trim().toLowerCase())
    .filter(Boolean).includes(agent.toLowerCase());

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

/** The Access identity: a person's email, or a service token's client ID. */
const agentIdentity = async (request: Request, access: CloudflareAccessContext | undefined) => {
  const identity = await access?.getIdentity().catch(() => undefined);
  if (identity?.email) return identity.email;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(request.headers.get("cf-access-jwt-assertion")!.split(".")[1]!)));
    if (typeof payload.common_name === "string" && payload.common_name) return `service-token:${payload.common_name}`;
    if (typeof payload.email === "string" && payload.email) return payload.email;
  } catch { /* fall through */ }
  return undefined;
};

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
 * `POST /receipts` `{ repo, subject, evidence }`. Only reachable through Access (the
 * Worker refuses anything else). The host signs what the agent says its passing run
 * read; it never trusts that claim for another repository, check or set of inputs.
 */
export async function issueReceipt(request: Request, environment: ReceiptEnvironment, exports: unknown,
  access: CloudflareAccessContext | undefined): Promise<Response> {
  if (request.method === "GET") {
    const keys = await receiptKeys(environment);
    return keys ? Response.json({ publicKey: keys.publicJwk }) : new Response("Receipts are not enabled", { status: 404 });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
    return new Response("Expected application/json", { status: 415 });
  const agent = await agentIdentity(request, access);
  if (!agent) return new Response("Unauthorized", { status: 401 });
  if (!environment.EFFECT_CI_RECEIPT_KEY) return new Response("Receipts are not enabled on this host; redeploy it", { status: 404 });
  // Access decides who may use the host; this list decides whose passes the host vouches for.
  if (!receiptIdentityAllowed(environment, agent))
    return new Response(`${agent} may not submit check evidence to this host, so its checks run on the host. ` +
      "Add it to EFFECT_CI_RECEIPT_IDENTITIES to allow it.", { status: 403 });
  const body = await request.text();
  if (body.length > maximumBody) return new Response("Evidence too large", { status: 413 });
  let input: { repo?: unknown; subject?: unknown; evidence?: unknown };
  try { input = JSON.parse(body); } catch { return new Response("Invalid JSON", { status: 400 }); }
  const { repo, subject, evidence } = input;
  if (typeof repo !== "string" || !repoName.test(repo) || !isSubject(subject) || !isEvidence(evidence))
    return new Response("Expected { repo, subject: { workflowId, stepId, task, command, scope: \"inputs\" }, evidence }", { status: 400 });
  // Bind receipts to repositories this host actually serves.
  if (!environment.ARTIFACTS) return new Response("This host has no Artifacts repositories", { status: 404 });
  try { using _ = await environment.ARTIFACTS.get(repo); } catch { return new Response(`Artifacts repository ${repo} not found`, { status: 404 }); }
  const bound: ReceiptSubject = { repo, workflowId: subject.workflowId, stepId: subject.stepId, task: subject.task,
    command: subject.command, scope: "inputs" };
  const receipt = await signReceipt(environment, bound, evidence, agent);
  await store(exports).add(repo, await subjectKey(bound), receipt);
  return Response.json({ claim: receipt.claim, signature: receipt.signature }, { status: 201 });
}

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
 * Host-side reuse: the evidence of every receipt this host signed for the run's
 * repository, verified here, where the key is. The run's container gets only this
 * list (see standalone-program.ts), never a receipt or the key.
 */
export const trustedEvidence = async (environment: ReceiptEnvironment, exports: unknown,
  parameters: { readonly repository: string }): Promise<ReadonlyArray<TrustedEvidence>> => {
  const repo = artifactsRepoName(parameters.repository, environment.EFFECT_CI_ARTIFACTS_NAMESPACE);
  if (!repo || !environment.EFFECT_CI_RECEIPT_KEY) return [];
  const trusted: TrustedEvidence[] = [];
  for (const receipt of await store(exports).forRepository(repo)) {
    const subject = receipt.claim?.subject;
    if (subject?.repo !== repo || !await verifyReceipt(environment, subject, receipt)) continue;
    const { repo: _, ...check } = subject;
    trusted.push({ subject: check, evidence: receipt.evidence, agent: receipt.claim.agent, issuedAt: receipt.claim.issuedAt });
  }
  return trusted;
};
