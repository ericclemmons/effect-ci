import { createContext, useContext, type ComponentType } from "react";

/**
 * Effect CI addition to the installed block: places where the host adds its
 * own parts. artifacts-commits.tsx renders `commitStatus` in each commit row
 * and the commit view's header, and `commitDetails` under the commit message.
 */
export interface ArtifactsSlots {
  commitStatus?: ComponentType<{ repo: string; hash: string }>;
  commitDetails?: ComponentType<{ repo: string; hash: string }>;
}

export const ArtifactsSlotsContext = createContext<ArtifactsSlots>({});

export const useArtifactsSlots = () => useContext(ArtifactsSlotsContext);
