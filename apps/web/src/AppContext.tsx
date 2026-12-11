import { createContext } from "react";
import type { ProjectFeatureFlags } from "./lib/types.js";

export interface ProjectProfile {
  id: string;
  name: string;
  color: string;
  projectIds: string[];
}

/** The profile every project starts in; its id is also the default Project Space scope. */
export const PERSONAL_PROFILE: ProjectProfile = { id: "personal", name: "Personal", color: "#2563eb", projectIds: [] };

export interface AppContextValue {
  projectName: string | null;
  setProjectName: (name: string | null) => void;
  /** The open project's own wiki/assets/reviews toggles; null until its config has loaded. */
  projectFeatures: ProjectFeatureFlags | null;
  setProjectFeatures: (features: ProjectFeatureFlags | null) => void;
  /** Project profiles (portfolio groupings) and the open one. Held for this visit only. */
  profiles: ProjectProfile[];
  activeProfile: ProjectProfile;
  selectProfile: (id: string) => void;
  createProfile: (name: string) => void;
  setProfileProjects: (id: string, projectIds: string[]) => void;
  /** Approvals, open decisions and blockers in the open project; drives the header pill. */
  needYouCount: number;
  setNeedYouCount: (count: number) => void;
}

export const AppContext = createContext<AppContextValue>({
  projectName: null,
  setProjectName: () => {},
  projectFeatures: null,
  setProjectFeatures: () => {},
  profiles: [PERSONAL_PROFILE],
  activeProfile: PERSONAL_PROFILE,
  selectProfile: () => {},
  createProfile: () => {},
  setProfileProjects: () => {},
  needYouCount: 0,
  setNeedYouCount: () => {},
});
