import { createContext, useContext, type ComponentType } from "react";

/**
 * Effect CI addition to the installed block: places where the host adds its
 * own parts. artifacts-commits.tsx renders `commitStatus` in each commit row
 * and the commit view's header, artifacts-repo-list.tsx `repoStatus`, and `commitDetails` under the commit message.
 */
export interface ArtifactsSlots {
  commitStatus?: ComponentType<{ repo: string; hash: string }>;
  /** Beside each repository in the list, outside its link. */
  repoStatus?: ComponentType<{ repo: string }>;
  commitDetails?: ComponentType<{ repo: string; hash: string }>;
}

export const ArtifactsSlotsContext = createContext<ArtifactsSlots>({});

export const useArtifactsSlots = () => useContext(ArtifactsSlotsContext);
