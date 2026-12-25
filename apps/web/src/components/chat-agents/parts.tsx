import type { AgentProfile, PersistentAgent } from "@konductor/schema";
import { agentStatusLabel, agentStatusTone } from "../../lib/persistentAgents.js";
import { useAuth } from "../../AuthContext.js";
import { StatusGlyph, type StatusGlyphKind } from "../StatusGlyph.js";

const GLYPHS: Partial<Record<PersistentAgent["status"], StatusGlyphKind>> = {
  published: "working",
  testing: "working",
  paused: "paused",
  suspended: "blocker",
  retired: "archived",
};

export function AgentStatusTag({ agent }: { agent: Pick<PersistentAgent, "status"> }) {
  const tone = agentStatusTone(agent.status);
  const glyph = GLYPHS[agent.status];
  return (
    <span className={`k-tag pa__status${tone ? ` k-tag--${tone}` : ""}`}>
      {glyph ? <StatusGlyph kind={glyph} size={10} /> : null}
      {agentStatusLabel(agent.status)}
    </span>
  );
}

/** Whether the signed-in person may change agents and bots: administrators, or anyone while sign-in is off. */
export function useCanManageAgents(): boolean {
  const { status } = useAuth();
  return !status?.principal || (status.principal.user.role === "admin" && status.principal.user.status !== "disabled");
}

export function ProfileOptions({ profiles, defaultProfileId }: { profiles: AgentProfile[]; defaultProfileId: string | null }) {
  const fallback = profiles.find((profile) => profile.id === defaultProfileId);
  return (
    <>
      <option value="">{fallback ? `Project default (${fallback.title})` : "Project default"}</option>
      {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.title}</option>)}
    </>
  );
}

