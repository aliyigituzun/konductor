import { useCallback, useEffect, useState } from "react";
import type { ChatLink } from "@konductor/schema";
import { createChatLink, listChatLinks, unlinkChatAccount, type ChatLinkOffer } from "../../lib/persistentAgents.js";
import { timeAgo, timeUntil } from "../../lib/labels.js";
import { ErrorNotice } from "../ErrorNotice.js";
import { CopyButton } from "../agents/CopyButton.js";

const CHANNEL_LABELS: Record<string, string> = { telegram: "Telegram", slack: "Slack" };

/** What to do with one bot's link: open it, or paste the code where a chat already exists. */
export function linkSteps(link: ChatLinkOffer["links"][number]): { open: string | null; paste: string } {
  const where = link.kind === "telegram" ? (link.username ? `your chat with @${link.username}` : "your chat with the bot") : "a direct message to the Slack app";
  return { open: link.url, paste: link.url ? `Already chatting with the bot? Paste the code into ${where}.` : `Send the code in ${where}.` };
}

/** Link the signed-in person's Telegram or Slack account, and list the accounts already linked. */
export function ChatLinkSection({ hasBots }: { hasBots: boolean }) {
  const [links, setLinks] = useState<ChatLink[] | null>(null);
  const [offer, setOffer] = useState<ChatLinkOffer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setLinks(await listChatLinks());
    } catch (err) {
      setError(err);
      setLinks((current) => current ?? []);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  // While a code is out, the account it links shows up here once it is used.
  useEffect(() => {
    if (!offer) return;
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [offer, load]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      setOffer(await createChatLink());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const unlink = async (link: ChatLink) => {
    if (!window.confirm(`Unlink ${link.external_username ? `@${link.external_username}` : link.label} on ${CHANNEL_LABELS[link.channel] ?? link.channel}? Agents stop recognising that account.`)) return;
    setError(null);
    try {
      await unlinkChatAccount(link);
      await load();
    } catch (err) {
      setError(err);
    }
  };

  const expired = offer ? Date.parse(offer.expires_at) <= Date.now() : false;

  return (
    <section className="k-section">
      <div className="k-section__header">
        Chat accounts<span className="k-section__count">{links?.length ?? 0}</span>
        <span className="k-spacer" />
        <button type="button" className="k-btn k-btn--sm" disabled={busy || !hasBots} onClick={() => void create()}>
          {busy ? "Creating…" : offer ? "New link" : "Link my chat account"}
        </button>
      </div>
      <div className="k-section__body k-section__body--flush">
        <ErrorNotice error={error} onDismiss={() => setError(null)} className="pa__inset" />
        {!hasBots ? <p className="k-section-empty pa__pad">Connect a bot first, then link your Telegram or Slack account so agents know who you are.</p> : null}
        {offer ? (
          <div className="pa__offer">
            {expired ? <div className="k-callout k-callout--warning">This code has expired. Create a new link.</div> : null}
            <div className="pa__code">
              <span className="k-label">Your code</span>
              <code className="k-mono pa__codevalue">{offer.token}</code>
              <CopyButton text={offer.token} className="k-btn k-btn--sm" />
              {!expired ? <span className="k-small">Works once, expires {timeUntil(offer.expires_at)}</span> : null}
            </div>
            {offer.links.length === 0 ? <p className="k-small">No bot is listening right now, so there is nowhere to send the code.</p> : (
              <ul className="pa__offerlist">
                {offer.links.map((link) => {
                  const steps = linkSteps(link);
                  return (
                    <li key={link.bot_id}>
                      {steps.open ? (
                        <div className="pa__offerline">
                          <a className="k-btn k-btn--sm k-btn--primary" href={steps.open} target="_blank" rel="noreferrer">Open in Telegram{link.username ? ` (@${link.username})` : ""}</a>
                          <span className="k-mono pa__url k-truncate">{steps.open}</span>
                          <CopyButton text={steps.open} label="Copy link" />
                        </div>
                      ) : null}
                      <span className="k-small">{steps.paste}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}
        {links === null ? <p className="k-loading pa__pad">Loading…</p> : links.length === 0 ? (
          hasBots ? <p className="k-section-empty pa__pad">No chat accounts linked yet</p> : null
        ) : links.map((link) => (
          <article key={`${link.channel}:${link.external_user_id}`} className="pa__botrow">
            <div className="pa__botmain">
              <div className="pa__agentname">
                <strong>{link.external_username ? `@${link.external_username}` : link.label}</strong>
                <span className="k-tag">{CHANNEL_LABELS[link.channel] ?? link.channel}</span>
              </div>
              <span className="pa__agentmeta">Acts as {link.label} · linked {timeAgo(link.linked_at)}</span>
            </div>
            <div className="pa__actions">
              <button type="button" className="k-btn k-btn--sm k-btn--danger" onClick={() => void unlink(link)}>Unlink</button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
