import React, { createContext, useContext, useEffect, useState } from "react";
import { FEATURE_FLAGS_CHANGED_EVENT, fetchHostFeatureFlags } from "./lib/registry.js";
import type { FeatureFlags } from "./lib/types.js";

/** Null until the first fetch resolves; callers should treat null as "assume enabled". */
const FeatureFlagsContext = createContext<FeatureFlags | null>(null);

export function FeatureFlagsProvider({ children }: { children: React.ReactNode }) {
  const [features, setFeatures] = useState<FeatureFlags | null>(null);

  useEffect(() => {
    let cancelled = false;
    function load() {
      fetchHostFeatureFlags().then((next) => { if (!cancelled) setFeatures(next); }).catch(() => {
        // Host unreachable: fall back to treating every feature as enabled.
      });
    }
    load();
    window.addEventListener(FEATURE_FLAGS_CHANGED_EVENT, load);
    return () => { cancelled = true; window.removeEventListener(FEATURE_FLAGS_CHANGED_EVENT, load); };
  }, []);

  return <FeatureFlagsContext.Provider value={features}>{children}</FeatureFlagsContext.Provider>;
}

/** Returns null until flags load; check `flags?.[key] ?? true` so features stay visible during that gap. */
export function useFeatureFlags(): FeatureFlags | null {
  return useContext(FeatureFlagsContext);
}
