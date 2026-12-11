import type { AdapterInfo, SkillInstallResult, SkillLink } from "../../lib/registry.js";
import type { AgentProfile, PromptPack, SkillProfile } from "../../lib/types.js";
import { AgentProfilesPanel } from "./AgentProfilesPanel.js";
import { AssetAccessPanel } from "./AssetAccessPanel.js";
import { ProviderConnectionsPanel, type ProviderConnectionDraft } from "./ProviderConnectionsPanel.js";
import type { ProfileDraft, PromptPackDraft } from "./helpers.js";
import { ModelsPanel } from "./ModelsPanel.js";
import { PromptPacksPanel } from "./PromptPacksPanel.js";
import { SkillProfilesPanel } from "./SkillProfilesPanel.js";
import "./Agents.css";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { XIcon } from "../icons.js";
import { ErrorNotice } from "../ErrorNotice.js";

export type ConfigurationSection = "profiles" | "models" | "providers" | "prompts" | "skills" | "assets";

interface AgentConfigurationDialogProps {
  open: boolean;
  projectId: string;
  section: ConfigurationSection;
  onSectionChange: (section: ConfigurationSection) => void;
  onClose: () => void;
  profiles: AgentProfile[];
  defaultProfile: string;
  adapters: AdapterInfo[];
  adaptersLoading: boolean;
  adaptersError: string | null;
  onRetryAdapters: () => void;
  profileDraft: ProfileDraft;
  onProfileDraftChange: (draft: ProfileDraft) => void;
  onAddProfile: () => void;
  onEditProfile: (id: string) => void;
  onDuplicateProfile: (id: string) => void;
  onCancelProfileEdit: () => void;
  onDeleteProfile: (id: string) => void;
  onSetDefaultProfile: (id: string) => void;
  maxConcurrentSessions: number | null;
  onSetMaxConcurrentSessions: (value: number | null) => void;
  providerConnections: import("../../lib/types.js").ProviderConnection[];
  providerDraft: ProviderConnectionDraft;
  onProviderDraftChange: (draft: ProviderConnectionDraft) => void;
  onAddProvider: () => void;
  onToggleProvider: (id: string) => void;
  onDeleteProvider: (id: string) => void;
  promptPacks: PromptPack[];
  packDraft: PromptPackDraft;
  onPackDraftChange: (draft: PromptPackDraft) => void;
  onAddPack: () => void;
  onDeletePack: (id: string) => void;
  skillProfiles: SkillProfile[];
  skillQuery: string;
  onSkillQueryChange: (query: string) => void;
  skillLink: SkillLink | null;
  skillLinkMessage: string | null;
  installingPackage: string | null;
  installResult: SkillInstallResult | null;
  onAddSkill: (link: SkillLink) => void;
  onInstallSkill: (link: SkillLink) => void;
  onDeleteSkill: (id: string) => void;
  busy: boolean;
  error: string | null;
  message: string | null;
}

const sections: Array<{ id: ConfigurationSection; label: string }> = [
  { id: "profiles", label: "Profiles" },
  { id: "models", label: "Models" },
  { id: "providers", label: "Providers" },
  { id: "prompts", label: "Prompt packs" },
  { id: "skills", label: "Skills" },
  { id: "assets", label: "Assets" },
];

/** Project-scoped launch configuration, kept out of the day-to-day fleet surface. */
export function AgentConfigurationDialog(props: AgentConfigurationDialogProps) {

  if (!props.open) return null;

  return (
    <ModalBackdrop onClose={props.onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-configuration-title"
        className="k-dialog k-dialog--config"
      >
        <div className="k-dialog__header">
          <span id="agent-configuration-title">Agent configuration</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={props.onClose}><XIcon /></button>
        </div>

        <div className="cfg__tabs" role="tablist">
          {sections.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={props.section === item.id}
              className={`cfg__tab${props.section === item.id ? " cfg__tab--active" : ""}`}
              onClick={() => props.onSectionChange(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="k-dialog__body">
          {props.adaptersError ? (
            <ErrorNotice error={props.adaptersError} onRetry={props.onRetryAdapters} className="ag__notice" />
          ) : props.error ? <ErrorNotice error={props.error} className="ag__notice" />
            : props.message ? <div className="ag__msg">{props.message}</div> : null}
          {props.section === "profiles" ? (
            <AgentProfilesPanel
              projectId={props.projectId}
              profiles={props.profiles}
              defaultProfile={props.defaultProfile}
              adapters={props.adapters}
              adaptersLoading={props.adaptersLoading}
              adaptersError={props.adaptersError}
              providerConnections={props.providerConnections}
              draft={props.profileDraft}
              onDraftChange={props.onProfileDraftChange}
              onAdd={props.onAddProfile}
              onEdit={props.onEditProfile}
              onDuplicate={props.onDuplicateProfile}
              onCancelEdit={props.onCancelProfileEdit}
              onDelete={props.onDeleteProfile}
              onSetDefault={props.onSetDefaultProfile}
              maxConcurrentSessions={props.maxConcurrentSessions}
              onSetMaxConcurrentSessions={props.onSetMaxConcurrentSessions}
              busy={props.busy}
            />
          ) : null}
          {props.section === "models" ? <ModelsPanel adapters={props.adapters} loading={props.adaptersLoading} /> : null}
          {props.section === "providers" ? <ProviderConnectionsPanel connections={props.providerConnections} adapters={props.adapters} draft={props.providerDraft} onDraftChange={props.onProviderDraftChange} onAdd={props.onAddProvider} onToggle={props.onToggleProvider} onDelete={props.onDeleteProvider} busy={props.busy} /> : null}
          {props.section === "prompts" ? (
            <PromptPacksPanel
              promptPacks={props.promptPacks}
              draft={props.packDraft}
              onDraftChange={props.onPackDraftChange}
              onAdd={props.onAddPack}
              onDelete={props.onDeletePack}
              busy={props.busy}
            />
          ) : null}
          {props.section === "skills" ? (
            <SkillProfilesPanel
              skillProfiles={props.skillProfiles}
              query={props.skillQuery}
              onQueryChange={props.onSkillQueryChange}
              link={props.skillLink}
              linkMessage={props.skillLinkMessage}
              installingPackage={props.installingPackage}
              installResult={props.installResult}
              onAdd={props.onAddSkill}
              onInstall={props.onInstallSkill}
              onDelete={props.onDeleteSkill}
              busy={props.busy}
            />
          ) : null}
          {props.section === "assets" ? (
            <AssetAccessPanel projectId={props.projectId} profiles={props.profiles} />
          ) : null}
        </div>
      </div>
    </ModalBackdrop>
  );
}
