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

  // Images runs asked for before a deploy built them (CI.Image). `#image/` keys never collide either.
  /** Remember a Dockerfile a run needs; returns when it was first asked for. */
  async requestImage(name: string, dockerfile: string, now: number): Promise<number> {
    const existing = await this.ctx.storage.get<{ dockerfile: string; requestedAt: number }>(`#image/${name}`);
    if (existing) return existing.requestedAt;
    await this.ctx.storage.put(`#image/${name}`, { dockerfile, requestedAt: now });
    return now;
  }
  /** Every requested image, newest first, for the host deploy to build. */
  async requestedImages(): Promise<ReadonlyArray<{ name: string; dockerfile: string }>> {
    const entries = await this.ctx.storage.list<{ dockerfile: string; requestedAt: number }>({ prefix: "#image/" });
    return [...entries].sort(([, a], [, b]) => b.requestedAt - a.requestedAt)
      .map(([key, value]) => ({ name: key.slice("#image/".length), dockerfile: value.dockerfile }));
  }
}
