import { createContext } from "react";
import type { ProjectFeatureFlags } from "./lib/types.js";

export interface AppContextValue {
  projectName: string | null;
  setProjectName: (name: string | null) => void;
  /** The open project's own wiki/assets/reviews toggles; null until its config has loaded. */
  projectFeatures: ProjectFeatureFlags | null;
  setProjectFeatures: (features: ProjectFeatureFlags | null) => void;
  projectProfileName: string;
  setProjectProfileName: (name: string) => void;
  /** The active Project Space; users, authentication, and remote access are scoped to it. */
  projectProfileId: string;
  setProjectProfileId: (id: string) => void;
}

export const AppContext = createContext<AppContextValue>({
  projectName: null,
  setProjectName: () => {},
  projectFeatures: null,
  setProjectFeatures: () => {},
  projectProfileName: "Personal",
  setProjectProfileName: () => {},
  projectProfileId: "personal",
  setProjectProfileId: () => {},
});
