import { sharedDigest } from "@effect-ci/cloudflare/shared-key";
import type { DependencySource } from "./dependency-image.ts";

/** The files a locked install reads at the repository root, by Git blob hash. */
const installInputs = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "package-lock.json", "npm-shrinkwrap.json",
  "yarn.lock", "bun.lock", "bun.lockb", ".npmrc"]);

/** The installed-workspace snapshot `repo`'s `revision` may start from: its own repository's only, with
 * the same root lockfile and install inputs. The snapshot is a whole Container, so it holds whatever
 * that repository's install scripts left behind. The install command checks every manifest itself. */
export const installedWorkspaceKey = async (source: Pick<DependencySource, "readCommit" | "readTree">, repo: string, revision: string): Promise<string | undefined> => {
  const commit = await source.readCommit(revision);
  const inputs = commit && (await source.readTree(commit.treeHash))?.filter(entry => installInputs.has(entry.name))
    .map(entry => [entry.name, entry.hash] as const).sort(([a], [b]) => a < b ? -1 : 1);
  return inputs?.some(([name]) => /lock/.test(name)) ? sharedDigest("installed-workspace", repo, JSON.stringify(inputs)) : undefined;
};
