import { useCallback, useEffect, useMemo, useState } from "react";
import type { AgentProfile, PersistentAgent } from "@konductor/schema";
import {
  agentIdFromName,
  agentRunStats,
  botLabel,
  createAgent,
  isValidAgentId,
  listAgents,
  listBots,
  listTaskRuns,
  listTemplates,
  runsSummary,
  type BotRecord,
  type TemplateEntry,
} from "../../lib/persistentAgents.js";
import { isMissingRoute } from "../../lib/sessions.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ErrorNotice } from "../ErrorNotice.js";
import { PlusIcon, XIcon } from "../icons.js";
import { AgentDetail } from "./AgentDetail.js";
import { BotsSection } from "./BotsSection.js";
import { ChatLinkSection } from "./ChatLinkSection.js";
import { AgentStatusTag, ProfileOptions, useCanManageAgents } from "./parts.js";
import "./ChatAgents.css";

interface ChatAgentsPanelProps {
  projectId: string;
  profiles: AgentProfile[];
  defaultProfileId: string | null;
  /** `?agent=` deep link: the agent whose page is open. */
  agentId: string | null;
  onOpenAgent: (agentId: string | null) => void;
  onOpenSession: (sessionId: string) => void;
}

export function ChatAgentsPanel({ projectId, profiles, defaultProfileId, agentId, onOpenAgent, onOpenSession }: ChatAgentsPanelProps) {
  const [agents, setAgents] = useState<PersistentAgent[] | null>(null);
  const [bots, setBots] = useState<BotRecord[]>([]);
  const [templates, setTemplates] = useState<TemplateEntry[]>([]);
  const [stats, setStats] = useState<ReturnType<typeof agentRunStats>>(new Map());
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [creating, setCreating] = useState(false);
  const canManage = useCanManageAgents();

  const load = useCallback(async () => {
    try {
      const [nextAgents, nextBots] = await Promise.all([listAgents(projectId), listBots()]);
      setAgents(nextAgents);
      setBots(nextBots);
      setUnavailable(false);
      setError(null);
      const [nextTemplates, runs] = await Promise.all([
        listTemplates(projectId).catch(() => []),
        listTaskRuns(projectId, { limit: 500 }).catch(() => []),
      ]);
      setTemplates(nextTemplates);
      setStats(agentRunStats(runs));
    } catch (err) {
      if (isMissingRoute(err)) setUnavailable(true);
      else setError(err);
      setAgents((current) => current ?? []);
    }
  }, [projectId]);

  useEffect(() => { void load(); }, [load, agentId]);

  if (unavailable) return <p className="k-section-empty">Chat agents are not available on this host.</p>;

  if (agentId) {
    return (
      <AgentDetail
        key={agentId}
        agentId={agentId}
        projectId={projectId}
        profiles={profiles}
        defaultProfileId={defaultProfileId}
        bots={bots}
        templates={templates}
        canManage={canManage}
        onBack={() => onOpenAgent(null)}
        onOpenSession={onOpenSession}
        onChanged={() => void load()}
      />
    );
  }

  const botsOf = (agent: PersistentAgent) => agent.channels
    .map((channel) => bots.find((bot) => bot.id === channel.bot_id))
    .filter((bot): bot is BotRecord => Boolean(bot));
  const templateTitle = (id: string) => templates.find((entry) => entry.template?.id === id)?.template?.title ?? id;

  return (
    <div className="pa">
      <ErrorNotice error={error} onRetry={() => void load()} />

      <section className="k-section">
        <div className="k-section__header">
          Agents<span className="k-section__count">{agents?.length ?? 0}</span>
          <span className="k-spacer" />
          {canManage ? <button type="button" className="k-btn k-btn--sm k-btn--primary" onClick={() => setCreating(true)}><PlusIcon /> New agent</button> : null}
        </div>
        <div className="k-section__body k-section__body--flush">
          {agents === null ? <p className="k-loading pa__pad">Loading…</p> : agents.length === 0 ? (
            <p className="k-section-empty pa__pad">No chat agents yet. An agent lives in Telegram or Slack, answers your team and runs tasks.</p>
          ) : agents.map((agent) => {
            const agentBots = botsOf(agent);
            return (
              <button key={agent.id} type="button" className="k-row pa__agentrow" onClick={() => onOpenAgent(agent.id)}>
                <span className="k-row__main pa__agentmain">
                  <span className="pa__agentname">
                    <strong>{agent.name}</strong>
                    <AgentStatusTag agent={agent} />
                  </span>
                  <span className="pa__agentmeta">
                    {agentBots.length ? agentBots.map(botLabel).join(", ") : "No bot yet"}
                    {agent.tasks.length ? ` · ${agent.tasks.map(templateTitle).join(", ")}` : ""}
                  </span>
                </span>
                <span className="k-row__meta">{runsSummary(stats.get(agent.id) ?? null)}</span>
              </button>
            );
          })}
        </div>
      </section>

      <BotsSection agents={agents ?? []} bots={bots} canManage={canManage} onChanged={() => void load()} />
      <ChatLinkSection hasBots={bots.some((bot) => bot.status !== "disabled")} />

      {creating ? (
        <CreateAgentDialog
          projectId={projectId}
          profiles={profiles}
          defaultProfileId={defaultProfileId}
          templates={templates}
          takenIds={(agents ?? []).map((agent) => agent.id)}
          onClose={() => setCreating(false)}
          onCreated={(agent) => {
            setCreating(false);
            void load();
            onOpenAgent(agent.id);
          }}
        />
      ) : null}
    </div>
  );
}

function CreateAgentDialog({ projectId, profiles, defaultProfileId, templates, takenIds, onClose, onCreated }: {
  projectId: string;
  profiles: AgentProfile[];
  defaultProfileId: string | null;
  templates: TemplateEntry[];
  takenIds: string[];
  onClose: () => void;
  onCreated: (agent: PersistentAgent) => void;
}) {
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [soul, setSoul] = useState("");
  const [profileId, setProfileId] = useState("");
  const [tasks, setTasks] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const effectiveId = idTouched ? id : agentIdFromName(name);
  const idProblem = !effectiveId ? null
    : !isValidAgentId(effectiveId) ? "Use lowercase letters, digits and dashes, up to 40."
    : takenIds.includes(effectiveId) ? "Another agent already uses this handle."
    : null;
  const usable = useMemo(() => templates.flatMap((entry) => entry.template ? [entry.template] : []), [templates]);
  const valid = name.trim().length > 0 && name.trim().length <= 64 && Boolean(effectiveId) && !idProblem;

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await createAgent(projectId, { id: effectiveId, name: name.trim(), soul, profile_id: profileId || null, tasks }));
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog pa__dialog" role="dialog" aria-modal="true" aria-labelledby="new-agent-title">
        <header className="k-dialog__header">
          <span id="new-agent-title">New chat agent</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body pa__form">
          <div className="k-field-grid">
            <label className="k-field">
              <span className="k-label">Name</span>
              <input className="k-input" maxLength={64} value={name} placeholder="Mira" autoFocus onChange={(event) => setName(event.target.value)} />
            </label>
            <label className="k-field">
              <span className="k-label">Handle</span>
              <input className="k-input k-mono" maxLength={40} value={effectiveId} placeholder="mira" onChange={(event) => { setIdTouched(true); setId(event.target.value.toLowerCase()); }} />
              {idProblem ? <span className="k-error">{idProblem}</span> : null}
            </label>
          </div>
          <label className="k-field">
            <span className="k-label">Personality and rules</span>
            <textarea className="k-textarea pa__soul" maxLength={20_000} value={soul} placeholder="Who the agent is, how it speaks, what it must never do." onChange={(event) => setSoul(event.target.value)} />
          </label>
          <label className="k-field">
            <span className="k-label">Profile</span>
            <select className="k-select" value={profileId} onChange={(event) => setProfileId(event.target.value)}>
              <ProfileOptions profiles={profiles} defaultProfileId={defaultProfileId} />
            </select>
          </label>
          <fieldset className="pa__fieldset">
            <legend className="k-label">Tasks it can run</legend>
            {usable.length === 0 ? <p className="k-small">No task templates in this project yet. Add them under Tasks.</p> : (
              <div className="k-checks">
                {usable.map((template) => (
                  <label key={template.id} className="k-check">
                    <input type="checkbox" checked={tasks.includes(template.id)} onChange={(event) => setTasks((current) => event.target.checked ? [...current, template.id] : current.filter((item) => item !== template.id))} />
                    {template.title ?? template.id}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          <ErrorNotice error={error} />
          <div className="k-actions">
            <span className="k-spacer" />
            <button type="button" className="k-btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy || !valid} onClick={() => void submit()}>{busy ? "Creating…" : "Create agent"}</button>
          </div>
        </div>
      </section>
    </ModalBackdrop>
  );
}
