import { useCallback, useEffect, useState } from "react";
import type { AgentProfile, AuthUser, TaskRun } from "@konductor/schema";
import {
  agentAction,
  agentActions,
  agentToForm,
  botLabel,
  canDeleteAgent,
  createAgentBotLink,
  deleteAgent,
  fetchAgent,
  formChanged,
  formProblems,
  formToPatch,
  listAgentRuns,
  nextScheduleId,
  percent,
  rollbackAgent,
  syncAgentCommands,
  updateAgent,
  type AgentAction,
  type AgentDetail as AgentDetailData,
  type AgentForm,
  type BotRecord,
  type TemplateEntry,
} from "../../lib/persistentAgents.js";
import { fetchConfiguration } from "../../lib/registry.js";
import { timeAgo } from "../../lib/labels.js";
import { ErrorNotice, ErrorState } from "../ErrorNotice.js";
import { ArrowLeftIcon, ChevronRightIcon, PlusIcon } from "../icons.js";
import { ENVIRONMENT_KINDS, environmentLabel } from "../sessions/timeline.js";
import { RunReportDialog } from "../tasks/RunReportDialog.js";
import { RunRow } from "../tasks/TasksPanel.js";
import { AgentStatusTag, ProfileOptions } from "./parts.js";

interface AgentDetailProps {
  agentId: string;
  projectId: string;
  profiles: AgentProfile[];
  defaultProfileId: string | null;
  bots: BotRecord[];
  templates: TemplateEntry[];
  canManage: boolean;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
  onChanged: () => void;
}

const CONFIRM: Partial<Record<AgentAction, string>> = {
  suspend: "Suspend this agent? It stops answering everywhere until it is published again.",
  retire: "Retire this agent? It stops for good and cannot be published again.",
};

export function AgentDetail({ agentId, projectId, profiles, defaultProfileId, bots, templates, canManage, onBack, onOpenSession, onChanged }: AgentDetailProps) {
  const [detail, setDetail] = useState<AgentDetailData | null>(null);
  const [form, setForm] = useState<AgentForm | null>(null);
  const [runs, setRuns] = useState<TaskRun[]>([]);
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [botLink, setBotLink] = useState<{ link: string; username: string } | null>(null);

  const load = useCallback(async (resetForm: boolean) => {
    try {
      const next = await fetchAgent(agentId);
      setDetail(next);
      if (resetForm) setForm(agentToForm(next.agent));
      setLoadError(null);
      setRuns(await listAgentRuns(agentId, 20).catch(() => []));
    } catch (err) {
      setLoadError(err);
    }
  }, [agentId]);

  useEffect(() => { void load(true); }, [load]);
  useEffect(() => {
    // People pickers need the member list; without sign-in there is none.
    fetchConfiguration({ type: "project", id: projectId, label: "", projectIds: [projectId] })
      .then((state) => setUsers(state.users.filter((user) => user.status !== "disabled")))
      .catch(() => setUsers([]));
  }, [projectId]);

  if (loadError && !detail) return <ErrorState error={loadError} onRetry={() => void load(true)} />;
  if (!detail || !form) return <p className="k-loading">Loading…</p>;

  const { agent, problems, metrics, versions } = detail;
  const retired = agent.status === "retired";
  const editable = canManage && !retired;
  const dirty = formChanged(agent, form);
  const formIssues = formProblems(form);
  const usableTemplates = templates.flatMap((entry) => entry.template ? [entry.template] : []);
  const templateTitle = (id: string) => usableTemplates.find((template) => template.id === id)?.title ?? id;
  const update = (patch: Partial<AgentForm>) => setForm({ ...form, ...patch });

  const run = async (key: string, work: () => Promise<unknown>, success?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await work();
      if (success) setNotice(success);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  const save = () => run("save", async () => {
    await updateAgent(agent.id, formToPatch(agent, form));
    await load(true);
  }, agent.status === "published" ? "Saved. People talking to the agent get the change now; publish to record a version." : "Saved.");

  const doAction = (action: AgentAction) => {
    const question = CONFIRM[action];
    if (question && !window.confirm(question)) return;
    void run(action, async () => {
      if (dirty) await updateAgent(agent.id, formToPatch(agent, form));
      await agentAction(agent.id, action);
      await load(true);
    });
  };

  const remove = () => {
    if (!window.confirm(`Delete ${agent.name}? This cannot be undone.`)) return;
    void run("delete", async () => {
      await deleteAgent(agent.id);
      onBack();
    });
  };

  const rollback = (version: number) => {
    if (!window.confirm(`Go back to version ${version}? Unsaved changes are lost.`)) return;
    void run(`rollback-${version}`, async () => {
      await rollbackAgent(agent.id, version);
      await load(true);
    }, `Version ${version} is published again.`);
  };

  const attachedBotIds = new Set(form.channels.map((channel) => channel.bot_id));
  const freeBots = bots.filter((bot) => !attachedBotIds.has(bot.id) && bot.role !== "manager" && bot.status !== "disabled");
  const manager = bots.find((bot) => bot.role === "manager" && bot.status !== "disabled");

  return (
    <div className="pa">
      <div className="pa__detailhead">
        <button type="button" className="k-btn k-btn--ghost k-btn--sm pa__back" onClick={onBack}><ArrowLeftIcon /> All chat agents</button>
        <div className="pa__titleline">
          <h2 className="k-display-sm pa__title">{agent.name}</h2>
          <AgentStatusTag agent={agent} />
          {agent.published_version ? <span className="k-small">Version {agent.published_version}</span> : null}
        </div>
        {agent.status === "suspended" && agent.suspended_reason ? <p className="k-small">{agent.suspended_reason}</p> : null}
        {canManage ? (
          <div className="k-actions">
            {agentActions(agent).map((button) => (
              <button
                key={button.action}
                type="button"
                className={`k-btn k-btn--sm${button.primary ? " k-btn--primary" : ""}${button.danger ? " k-btn--danger" : ""}`}
                disabled={busy !== null || (button.action === "publish" || button.action === "test" ? (problems.length > 0 && !dirty) || formIssues.length > 0 : false)}
                onClick={() => doAction(button.action)}
              >
                {busy === button.action ? "Working…" : button.label}
              </button>
            ))}
            {canDeleteAgent(agent.status) ? <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy !== null} onClick={remove}>Delete</button> : null}
          </div>
        ) : <p className="k-small">Only an administrator can change chat agents.</p>}
      </div>

      {problems.length ? (
        <div className="k-callout k-callout--warning pa__problems">
          <strong>Before it can listen</strong>
          <ul>{problems.map((problem, index) => <li key={index}>{problem}</li>)}</ul>
        </div>
      ) : null}
      <ErrorNotice error={error} onDismiss={() => setError(null)} />
      {notice ? <div className="k-callout k-callout--success">{notice}</div> : null}

      {metrics.runs > 0 ? (
        <section className="k-section">
          <div className="k-metrics">
            <div className="k-metric"><span className="k-metric__label">Runs</span><span className="k-metric__value">{metrics.runs}</span></div>
            {metrics.success_rate !== null ? <div className="k-metric"><span className="k-metric__label">Succeeded</span><span className="k-metric__value">{percent(metrics.success_rate)}</span></div> : null}
            {metrics.first_try_rate !== null ? <div className="k-metric"><span className="k-metric__label">First try</span><span className="k-metric__value">{percent(metrics.first_try_rate)}</span></div> : null}
            {metrics.median_minutes !== null ? <div className="k-metric"><span className="k-metric__label">Typical run</span><span className="k-metric__value">{Math.max(1, Math.round(metrics.median_minutes))} min</span></div> : null}
            {metrics.cost_per_successful_run_usd !== null ? <div className="k-metric"><span className="k-metric__label">Cost per success</span><span className="k-metric__value">${metrics.cost_per_successful_run_usd.toFixed(2)}</span></div> : null}
          </div>
        </section>
      ) : null}

      <fieldset className="pa__editor" disabled={!editable}>
        {editable && (dirty || formIssues.length) ? (
          <div className="pa__savebar">
            {formIssues.length ? <span className="k-error">{formIssues[0]}</span> : <span className="k-small">Unsaved changes</span>}
            <span className="k-spacer" />
            <button type="button" className="k-btn k-btn--sm" disabled={busy !== null} onClick={() => setForm(agentToForm(agent))}>Discard</button>
            <button type="button" className="k-btn k-btn--sm k-btn--primary" disabled={busy !== null || formIssues.length > 0} onClick={() => void save()}>{busy === "save" ? "Saving…" : "Save changes"}</button>
          </div>
        ) : null}

        <section className="k-section">
          <div className="k-section__header">Identity</div>
          <div className="k-section__body pa__form">
            <label className="k-field">
              <span className="k-label">Name</span>
              <input className="k-input" maxLength={64} value={form.name} onChange={(event) => update({ name: event.target.value })} />
            </label>
            <label className="k-field">
              <span className="k-label">Personality and rules</span>
              <textarea className="k-textarea pa__soul" maxLength={20_000} value={form.soul} placeholder="Who the agent is, how it speaks, what it must never do." onChange={(event) => update({ soul: event.target.value })} />
            </label>
          </div>
        </section>

        <section className="k-section">
          <div className="k-section__header">Work</div>
          <div className="k-section__body pa__form">
            <label className="k-field">
              <span className="k-label">Profile</span>
              <select className="k-select" value={form.profile_id} onChange={(event) => update({ profile_id: event.target.value })}>
                <ProfileOptions profiles={profiles} defaultProfileId={defaultProfileId} />
              </select>
            </label>
            <fieldset className="pa__fieldset">
              <legend className="k-label">Tasks it can run</legend>
              {usableTemplates.length === 0 && form.tasks.length === 0 ? <p className="k-small">No task templates in this project yet.</p> : (
                <div className="k-checks">
                  {[...new Set([...usableTemplates.map((template) => template.id), ...form.tasks])].map((id) => (
                    <label key={id} className="k-check">
                      <input type="checkbox" checked={form.tasks.includes(id)} onChange={(event) => update({ tasks: event.target.checked ? [...form.tasks, id] : form.tasks.filter((item) => item !== id) })} />
                      {templateTitle(id)}
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
            <label className="k-check">
              <input type="checkbox" checked={form.free_form} onChange={(event) => update({ free_form: event.target.checked })} />
              Also answer free-form requests, not only tasks
            </label>
          </div>
        </section>

        <section className="k-section">
          <div className="k-section__header">
            Bots and chats
            <span className="k-spacer" />
            {canManage && agent.channels.length ? (
              <button type="button" className="k-btn k-btn--sm" disabled={busy !== null} onClick={(event) => { event.preventDefault(); void run("sync", () => syncAgentCommands(agent.id), "Chat commands updated."); }}>
                Update chat commands
              </button>
            ) : null}
          </div>
          <div className="k-section__body pa__form">
            {form.channels.length === 0 ? <p className="k-section-empty">No bot yet. Add one so people can reach the agent.</p> : form.channels.map((channel, index) => {
              const bot = bots.find((item) => item.id === channel.bot_id);
              return (
                <div key={channel.bot_id} className="pa__channel">
                  <div className="pa__agentname">
                    <strong>{bot ? botLabel(bot) : "Removed bot"}</strong>
                    <span className="k-spacer" />
                    <button type="button" className="k-btn k-btn--sm k-btn--ghost" onClick={() => update({ channels: form.channels.filter((_, at) => at !== index) })}>Remove</button>
                  </div>
                  <ChatsEditor
                    chats={channel.chats}
                    onChange={(chats) => update({ channels: form.channels.map((item, at) => at === index ? { ...item, chats } : item) })}
                  />
                </div>
              );
            })}
            <div className="k-actions">
              {freeBots.length ? (
                <select className="k-select pa__inline" aria-label="Add a bot" value="" onChange={(event) => {
                  const bot = bots.find((item) => item.id === event.target.value);
                  if (bot) update({ channels: [...form.channels, { kind: bot.kind, bot_id: bot.id, chats: [] }] });
                }}>
                  <option value="">Add a bot…</option>
                  {freeBots.map((bot) => <option key={bot.id} value={bot.id}>{botLabel(bot)}</option>)}
                </select>
              ) : null}
              {manager && canManage && !retired ? (
                <button type="button" className="k-btn k-btn--sm" disabled={busy !== null} onClick={() => void run("bot-link", async () => {
                  const result = await createAgentBotLink(agent.id);
                  setBotLink({ link: result.link, username: result.username });
                })}>Create its own Telegram bot</button>
              ) : null}
            </div>
            {botLink ? (
              <div className="k-callout">
                <a className="k-link" href={botLink.link} target="_blank" rel="noreferrer">Open in Telegram</a> to create @{botLink.username}. It joins this agent once Telegram confirms.
              </div>
            ) : null}
            <fieldset className="pa__fieldset">
              <legend className="k-label">In group chats</legend>
              <label className="k-check">
                <input type="radio" name="group-mode" checked={form.group_mode === "mention_only"} onChange={() => update({ group_mode: "mention_only" })} />
                Answer only when mentioned, replied to or given a command
              </label>
              <label className="k-check">
                <input type="radio" name="group-mode" checked={form.group_mode === "watch"} onChange={() => update({ group_mode: "watch" })} />
                Read everything and speak up when useful
              </label>
            </fieldset>
          </div>
        </section>

        <section className="k-section">
          <div className="k-section__header">Access</div>
          <div className="k-section__body pa__form">
            <label className="k-field">
              <span className="k-label">Tools in conversation</span>
              <textarea className="k-textarea k-mono pa__tools" spellCheck={false} value={form.tools} onChange={(event) => update({ tools: event.target.value })} />
              <span className="k-small">One per line. Task runs use their template's tools instead.</span>
            </label>
            <label className="k-field">
              <span className="k-label">Environment</span>
              <select className="k-select" value={form.environment} onChange={(event) => update({ environment: event.target.value })}>
                <option value="none">None (no repository access)</option>
                {ENVIRONMENT_KINDS.map((kind) => <option key={kind} value={kind}>{environmentLabel(kind)}</option>)}
              </select>
            </label>
            <fieldset className="pa__fieldset">
              <legend className="k-label">Memory</legend>
              <div className="k-checks">
                <label className="k-check"><input type="checkbox" checked={form.memory.agent} onChange={(event) => update({ memory: { ...form.memory, agent: event.target.checked } })} />Its own notes</label>
                <label className="k-check"><input type="checkbox" checked={form.memory.chat} onChange={(event) => update({ memory: { ...form.memory, chat: event.target.checked } })} />Notes per chat</label>
                <label className="k-check"><input type="checkbox" checked={form.memory.project} onChange={(event) => update({ memory: { ...form.memory, project: event.target.checked } })} />The project's memory</label>
              </div>
            </fieldset>
          </div>
        </section>

        <section className="k-section">
          <div className="k-section__header">Budget</div>
          <div className="k-section__body">
            <div className="k-field-grid">
              {([["per_run_usd", "Per run $"], ["per_day_usd", "Per day $"], ["per_month_usd", "Per month $"]] as const).map(([key, label]) => (
                <label key={key} className="k-field">
                  <span className="k-label">{label}</span>
                  <input className="k-input" inputMode="decimal" placeholder="No limit" value={form.budget[key]} onChange={(event) => update({ budget: { ...form.budget, [key]: event.target.value } })} />
                </label>
              ))}
            </div>
          </div>
        </section>

        <section className="k-section">
          <div className="k-section__header">
            Schedules<span className="k-section__count">{form.schedules.length}</span>
          </div>
          <div className="k-section__body pa__form">
            {form.schedules.length === 0 ? <p className="k-section-empty">No schedules. A schedule runs a task at set times and reports to the agent's owner.</p> : (
              <table className="k-table k-table--static pa__schedules">
                <thead><tr><th>Task</th><th>When (cron)</th><th>Time zone</th><th>On</th><th /></tr></thead>
                <tbody>
                  {form.schedules.map((schedule, index) => {
                    const set = (patch: Partial<typeof schedule>) => update({ schedules: form.schedules.map((item, at) => at === index ? { ...item, ...patch } : item) });
                    return (
                      <tr key={schedule.id}>
                        <td>
                          <select className="k-select" aria-label="Task" value={schedule.template_id} onChange={(event) => set({ template_id: event.target.value })}>
                            <option value="">Choose…</option>
                            {[...new Set([...form.tasks, schedule.template_id].filter(Boolean))].map((id) => <option key={id} value={id}>{templateTitle(id)}</option>)}
                          </select>
                        </td>
                        <td><input className="k-input k-mono" aria-label="Cron" placeholder="0 9 * * 1" value={schedule.cron} onChange={(event) => set({ cron: event.target.value })} /></td>
                        <td><input className="k-input" aria-label="Time zone" placeholder="Host time" value={schedule.time_zone ?? ""} onChange={(event) => set({ time_zone: event.target.value || null })} /></td>
                        <td><input type="checkbox" aria-label="Enabled" checked={schedule.enabled} onChange={(event) => set({ enabled: event.target.checked })} /></td>
                        <td><button type="button" className="k-btn k-btn--sm k-btn--ghost" onClick={() => update({ schedules: form.schedules.filter((_, at) => at !== index) })}>Remove</button></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <div className="k-actions">
              <button type="button" className="k-btn k-btn--sm" disabled={form.tasks.length === 0} onClick={() => {
                const templateId = form.tasks[0] ?? "";
                update({ schedules: [...form.schedules, { id: nextScheduleId(templateId, form.schedules.map((item) => item.id)), template_id: templateId, cron: "0 9 * * 1", time_zone: null, inputs: {}, chat: null, enabled: true }] });
              }}><PlusIcon /> Schedule</button>
              {form.tasks.length === 0 ? <span className="k-small">Give the agent a task first.</span> : null}
            </div>
          </div>
        </section>

        <section className="k-section">
          <div className="k-section__header">People</div>
          <div className="k-section__body pa__form">
            {users.length ? (
              <label className="k-field">
                <span className="k-label">Owner</span>
                <select className="k-select" value={form.people.owner_user_id ?? ""} onChange={(event) => update({ people: { ...form.people, owner_user_id: event.target.value || null } })}>
                  <option value="">Nobody</option>
                  {users.map((user) => <option key={user.id} value={user.id}>{user.display_name}</option>)}
                </select>
                <span className="k-small">Scheduled reports go to the owner.</span>
              </label>
            ) : null}
            <fieldset className="pa__fieldset">
              <legend className="k-label">Who may talk to it</legend>
              <label className="k-check">
                <input type="radio" name="talkers" checked={form.people.talkers === "linked_members"} onChange={() => update({ people: { ...form.people, talkers: "linked_members" } })} />
                Every project member with a linked chat account
              </label>
              <label className="k-check">
                <input type="radio" name="talkers" checked={form.people.talkers === "listed"} disabled={users.length === 0} onChange={() => update({ people: { ...form.people, talkers: "listed" } })} />
                Only the people listed
              </label>
              {form.people.talkers === "listed" && users.length ? (
                <div className="k-checks pa__people">
                  {users.map((user) => (
                    <label key={user.id} className="k-check">
                      <input type="checkbox" checked={form.people.talker_user_ids.includes(user.id)} onChange={(event) => update({ people: { ...form.people, talker_user_ids: event.target.checked ? [...form.people.talker_user_ids, user.id] : form.people.talker_user_ids.filter((id) => id !== user.id) } })} />
                      {user.display_name}
                    </label>
                  ))}
                </div>
              ) : null}
            </fieldset>
          </div>
        </section>
      </fieldset>

      <section className="k-section">
        <div className="k-section__header">Recent runs<span className="k-section__count">{runs.length}</span></div>
        <div className="k-section__body k-section__body--flush">
          {runs.length === 0 ? <p className="k-section-empty pa__pad">No runs yet</p> : runs.map((item) => (
            <RunRow key={item.id} run={item} title={templateTitle(item.template_id)} onOpen={() => setOpenRun(item.id)} />
          ))}
        </div>
      </section>

      {versions.length ? (
        <details className="k-section">
          <summary className="k-section__header k-section__summary">
            <ChevronRightIcon className="k-chevron" />
            Versions<span className="k-section__count">{versions.length}</span>
          </summary>
          <div className="k-section__body k-section__body--flush">
            {versions.map((version) => (
              <div key={version.version} className="pa__botrow">
                <div className="pa__botmain">
                  <strong>Version {version.version}</strong>
                  <span className="pa__agentmeta">Published {timeAgo(version.published_at)}{users.find((user) => user.id === version.published_by_user_id) ? ` by ${users.find((user) => user.id === version.published_by_user_id)!.display_name}` : ""}</span>
                </div>
                <div className="pa__actions">
                  {version.version === agent.published_version ? <span className="k-tag">Current</span> : canManage && !retired ? (
                    <button type="button" className="k-btn k-btn--sm" disabled={busy !== null} onClick={() => rollback(version.version)}>{busy === `rollback-${version.version}` ? "Rolling back…" : "Roll back to this"}</button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}

      {openRun ? (
        <RunReportDialog
          key={openRun}
          runId={openRun}
          titleOf={templateTitle}
          onClose={() => setOpenRun(null)}
          onOpenSession={onOpenSession}
          onChanged={() => void load(false)}
        />
      ) : null}
    </div>
  );
}

function ChatsEditor({ chats, onChange }: { chats: AgentForm["channels"][number]["chats"]; onChange: (chats: AgentForm["channels"][number]["chats"]) => void }) {
  const [chatId, setChatId] = useState("");
  const [title, setTitle] = useState("");
  const add = () => {
    const id = chatId.trim();
    if (!id || chats.some((chat) => chat.chat_id === id)) return;
    onChange([...chats, { chat_id: id, thread_id: null, title: title.trim() || null }]);
    setChatId("");
    setTitle("");
  };
  return (
    <div className="pa__chats">
      <span className="k-small">{chats.length ? "Group chats:" : "Direct messages only."}</span>
      {chats.map((chat) => (
        <span key={chat.chat_id} className="k-tag pa__chat">
          {chat.title ?? chat.chat_id}
          <button type="button" className="pa__chat-x" aria-label={`Remove ${chat.title ?? chat.chat_id}`} onClick={() => onChange(chats.filter((item) => item.chat_id !== chat.chat_id))}>×</button>
        </span>
      ))}
      <input className="k-input pa__inline k-mono" aria-label="Group chat id" placeholder="Group chat id" value={chatId} onChange={(event) => setChatId(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
      <input className="k-input pa__inline" aria-label="Group name" placeholder="Name" value={title} onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
      <button type="button" className="k-btn k-btn--sm" disabled={!chatId.trim()} onClick={add}>Add group</button>
    </div>
  );
}
