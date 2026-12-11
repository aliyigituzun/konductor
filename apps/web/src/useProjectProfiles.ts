import { useCallback, useMemo, useState } from "react";
import { PERSONAL_PROFILE, type ProjectProfile } from "./AppContext.js";

const COLORS = ["#7c3aed", "#c2410c", "#047857", "#be185d"];

/** A slug of the name that no existing profile uses. */
export function nextProfileId(name: string, taken: string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "profile";
  let id = base;
  for (let suffix = 2; taken.includes(id); suffix += 1) id = `${base}-${suffix}`;
  return id;
}

/** Project profiles live above the pages, so the header menu can switch them anywhere. */
export function useProjectProfiles() {
  const [profiles, setProfiles] = useState<ProjectProfile[]>([PERSONAL_PROFILE]);
  const [activeId, selectProfile] = useState(PERSONAL_PROFILE.id);
  const activeProfile = profiles.find((profile) => profile.id === activeId) ?? profiles[0]!;

  const createProfile = useCallback((name: string) => {
    const id = nextProfileId(name, profiles.map((profile) => profile.id));
    setProfiles((current) => [...current, { id, name, color: COLORS[(current.length - 1) % COLORS.length]!, projectIds: [] }]);
    selectProfile(id);
  }, [profiles]);

  const setProfileProjects = useCallback((id: string, projectIds: string[]) => {
    setProfiles((current) => current.some((profile) => profile.id === id && profile.projectIds.join() !== projectIds.join())
      ? current.map((profile) => profile.id === id ? { ...profile, projectIds } : profile)
      : current);
  }, []);

  return useMemo(() => ({ profiles, activeProfile, selectProfile, createProfile, setProfileProjects }), [profiles, activeProfile, createProfile, setProfileProjects]);
}
