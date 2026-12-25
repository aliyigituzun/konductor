import { useState } from "react";
import type { PersistentAgent } from "@konductor/schema";
import {
  botLabel,
  botStateLabel,
  connectSlackApp,
  connectTelegramBot,
  fetchSlackManifest,
  removeBot,
  updateBot,
  type BotRecord,
} from "../../lib/persistentAgents.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ErrorNotice } from "../ErrorNotice.js";
import { XIcon } from "../icons.js";
import { CopyButton } from "../agents/CopyButton.js";

interface BotsSectionProps {
  agents: PersistentAgent[];
  bots: BotRecord[];
  canManage: boolean;
  onChanged: () => void;
}

function botRoleLine(bot: BotRecord, agents: PersistentAgent[]): string {
  const name = (id: string | null) => (id ? agents.find((agent) => agent.id === id)?.name ?? null : null);
  if (bot.role === "manager") return "Creates a Telegram bot for each agent";
  const speaks = name(bot.agent_id);
  if (speaks) return `Speaks for ${speaks}`;
  const fallback = name(bot.default_agent_id);
  if (fallback) return `Direct messages go to ${fallback}`;
  const users = agents.filter((agent) => agent.channels.some((channel) => channel.bot_id === bot.id)).map((agent) => agent.name);
  return users.length ? `Used by ${users.join(", ")}` : "Not used by an agent in this project";
}

export function BotsSection({ agents, bots, canManage, onChanged }: BotsSectionProps) {
  const [connecting, setConnecting] = useState<"telegram" | "slack" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notes, setNotes] = useState<string[]>([]);

  const act = async (botId: string, work: () => Promise<unknown>) => {
    setBusy(botId);
    setError(null);
    try {
      await work();
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="k-section">
      <div className="k-section__header">
        Bots<span className="k-section__count">{bots.length}</span>
        <span className="k-spacer" />
        {canManage ? (
          <>
            <button type="button" className="k-btn k-btn--sm" onClick={() => setConnecting("telegram")}>Connect Telegram bot</button>
            <button type="button" className="k-btn k-btn--sm" onClick={() => setConnecting("slack")}>Connect Slack app</button>
          </>
        ) : null}
      </div>
      <div className="k-section__body k-section__body--flush">
        <ErrorNotice error={error} onDismiss={() => setError(null)} className="pa__inset" />
        {notes.length ? (
          <div className="k-callout k-callout--warning pa__inset">
            {notes.map((note, index) => <div key={index}>{note}</div>)}
          </div>
        ) : null}
        {bots.length === 0 ? <p className="k-section-empty pa__pad">No bots connected. Agents talk to people through a Telegram bot or a Slack app.</p> : bots.map((bot) => {
          const state = botStateLabel(bot);
          return (
            <article key={bot.id} className="pa__botrow">
              <div className="pa__botmain">
                <div className="pa__agentname">
                  <strong>{botLabel(bot)}</strong>
                  <span className={`k-tag${state.tone ? ` k-tag--${state.tone}` : ""}`}>{state.label}</span>
                </div>
                <span className="pa__agentmeta">{botRoleLine(bot, agents)}</span>
                {bot.error ? <span className="pa__bot-error">{bot.error}</span> : null}
              </div>
              {canManage ? (
                <div className="pa__actions">
                  <button type="button" className="k-btn k-btn--sm" disabled={busy !== null} onClick={() => void act(bot.id, () => updateBot(bot.id, { status: bot.status === "disabled" ? "active" : "disabled" }))}>
                    {bot.status === "disabled" ? "Enable" : "Disable"}
                  </button>
                  <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy !== null} onClick={() => {
                    if (window.confirm(`Remove ${botLabel(bot)}? Agents using it stop answering there.`)) void act(bot.id, () => removeBot(bot.id));
                  }}>Remove</button>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>

      {connecting === "telegram" ? (
        <TelegramDialog
          agents={agents}
          onClose={() => setConnecting(null)}
          onConnected={(nextNotes) => {
            setConnecting(null);
            setNotes(nextNotes);
            onChanged();
          }}
        />
      ) : null}
      {connecting === "slack" ? (
        <SlackDialog
          agents={agents}
          onClose={() => setConnecting(null)}
          onConnected={() => {
            setConnecting(null);
            setNotes([]);
            onChanged();
          }}
        />
      ) : null}
    </section>
  );
}

function AgentSelect({ agents, value, onChange, label, empty }: { agents: PersistentAgent[]; value: string; onChange: (value: string) => void; label: string; empty: string }) {
  return (
    <label className="k-field">
      <span className="k-label">{label}</span>
      <select className="k-select" value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{empty}</option>
        {agents.filter((agent) => agent.status !== "retired").map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
    </label>
  );
}

function TelegramDialog({ agents, onClose, onConnected }: { agents: PersistentAgent[]; onClose: () => void; onConnected: (notes: string[]) => void }) {
  const [token, setToken] = useState("");
  const [role, setRole] = useState<"agent" | "manager">("agent");
  const [agentId, setAgentId] = useState(agents.length === 1 ? agents[0]!.id : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const tokenLooksRight = /^\d+:[A-Za-z0-9_-]{20,}$/.test(token.trim());

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await connectTelegramBot({ token: token.trim(), role, ...(role === "agent" && agentId ? { agent_id: agentId } : {}) });
      setToken("");
      onConnected(result.notes ?? []);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog pa__dialog" role="dialog" aria-modal="true" aria-labelledby="tg-title">
        <header className="k-dialog__header">
          <span id="tg-title">Connect a Telegram bot</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body pa__form">
          <ol className="pa__steps">
            <li>Open <a className="k-link" href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a> in Telegram and send /newbot.</li>
            <li>Paste the token it gives you below.</li>
          </ol>
          <label className="k-field">
            <span className="k-label">Bot token</span>
            <input className="k-input k-mono" type="password" autoComplete="off" spellCheck={false} value={token} onChange={(event) => setToken(event.target.value)} />
            {token && !tokenLooksRight ? <span className="k-error">A token looks like 123456:ABC-DEF…</span> : null}
          </label>
          <label className="k-field">
            <span className="k-label">Use</span>
            <select className="k-select" value={role} onChange={(event) => setRole(event.target.value as "agent" | "manager")}>
              <option value="agent">Speaks for one agent</option>
              <option value="manager">Manager: creates a bot for each agent</option>
            </select>
          </label>
          {role === "agent" ? <AgentSelect agents={agents} value={agentId} onChange={setAgentId} label="Agent" empty="Choose later" /> : null}
          <ErrorNotice error={error} />
          <div className="k-actions">
            <span className="k-spacer" />
            <button type="button" className="k-btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy || !tokenLooksRight} onClick={() => void submit()}>{busy ? "Connecting…" : "Connect"}</button>
          </div>
        </div>
      </section>
    </ModalBackdrop>
  );
}

function SlackDialog({ agents, onClose, onConnected }: { agents: PersistentAgent[]; onClose: () => void; onConnected: () => void }) {
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [agentId, setAgentId] = useState(agents.length === 1 ? agents[0]!.id : "");
  const [manifest, setManifest] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const valid = botToken.trim().startsWith("xoxb-") && appToken.trim().startsWith("xapp-");

  const showManifest = async () => {
    setError(null);
    try {
      setManifest(JSON.stringify(await fetchSlackManifest("Konductor"), null, 2));
    } catch (err) {
      setError(err);
    }
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await connectSlackApp({ bot_token: botToken.trim(), app_token: appToken.trim(), ...(agentId ? { default_agent_id: agentId } : {}) });
      setBotToken("");
      setAppToken("");
      onConnected();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog pa__dialog" role="dialog" aria-modal="true" aria-labelledby="slack-title">
        <header className="k-dialog__header">
          <span id="slack-title">Connect a Slack app</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </header>
        <div className="k-dialog__body pa__form">
          <ol className="pa__steps">
            <li>
              Create an app at <a className="k-link" href="https://api.slack.com/apps?new_app=1" target="_blank" rel="noreferrer">api.slack.com/apps</a> from a manifest.{" "}
              {manifest === null ? <button type="button" className="k-link" onClick={() => void showManifest()}>Show the manifest</button> : null}
            </li>
            <li>Install it to your workspace and copy the bot token (xoxb-).</li>
            <li>Under Basic Information, create an app-level token with connections:write (xapp-).</li>
          </ol>
          {manifest !== null ? (
            <div className="pa__manifest">
              <div className="k-actions"><span className="k-label">Manifest</span><span className="k-spacer" /><CopyButton text={manifest} /></div>
              <pre className="pa__pre">{manifest}</pre>
            </div>
          ) : null}
          <label className="k-field">
            <span className="k-label">Bot token</span>
            <input className="k-input k-mono" type="password" autoComplete="off" spellCheck={false} placeholder="xoxb-…" value={botToken} onChange={(event) => setBotToken(event.target.value)} />
          </label>
          <label className="k-field">
            <span className="k-label">App-level token</span>
            <input className="k-input k-mono" type="password" autoComplete="off" spellCheck={false} placeholder="xapp-…" value={appToken} onChange={(event) => setAppToken(event.target.value)} />
          </label>
          <AgentSelect agents={agents} value={agentId} onChange={setAgentId} label="Direct messages go to" empty="Choose later" />
          <ErrorNotice error={error} />
          <div className="k-actions">
            <span className="k-spacer" />
            <button type="button" className="k-btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy || !valid} onClick={() => void submit()}>{busy ? "Connecting…" : "Connect"}</button>
          </div>
        </div>
      </section>
    </ModalBackdrop>
  );
}
