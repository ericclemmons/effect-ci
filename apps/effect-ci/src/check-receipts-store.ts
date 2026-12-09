import { DurableObject } from "cloudflare:workers";
import type { CheckReceipt } from "@effect-ci-testbed/ci/input-evidence-match";

// Keep the newest receipts per check: a check rarely has more live input sets than branches.
const maximumReceipts = 5;

/** Receipt storage. Integrity comes from the host's signature, not from this store. */
export class CheckReceipts extends DurableObject {
  async forRepository(repo: string): Promise<ReadonlyArray<CheckReceipt>> {
    const lists = await this.ctx.storage.list<ReadonlyArray<CheckReceipt>>({ prefix: `${repo}/` });
    return [...lists.values()].flat();
  }
  async add(repo: string, key: string, receipt: CheckReceipt): Promise<void> {
    const existing = (await this.ctx.storage.get<ReadonlyArray<CheckReceipt>>(`${repo}/${key}`)) ?? [];
    await this.ctx.storage.put(`${repo}/${key}`,
      [receipt, ...existing.filter(entry => entry.claim.evidence !== receipt.claim.evidence)].slice(0, maximumReceipts));
  }

  // Run index for Artifacts pushes. `#` keys never collide with `${repo}/` receipts.
  /** The run answering this commit, when it is not the commit's own first run. */
  async runFor(repo: string, revision: string): Promise<string | undefined> {
    return this.ctx.storage.get<string>(`#run-commit/${repo}/${revision}`);
  }
  async setRunFor(repo: string, revision: string, instanceId: string): Promise<void> {
    await this.ctx.storage.put(`#run-commit/${repo}/${revision}`, instanceId);
  }
  /** A run that passed for exactly this tree and toolchain. */
  async passedRun(repo: string, key: string): Promise<string | undefined> {
    return this.ctx.storage.get<string>(`#run-tree/${repo}/${key}`);
  }
  async recordPassed(repo: string, key: string, instanceId: string): Promise<void> {
    await this.ctx.storage.put(`#run-tree/${repo}/${key}`, instanceId);
  }
}
