import { useEffect, useState } from "react";
import type { SshAccess } from "@konductor/schema";
import { InputError, fetchHostSshAccess, formatApiError, saveHostSshAccess } from "../lib/registry.js";
import { ErrorNotice } from "./ErrorNotice.js";

type Draft = { host: string; user: string; port: string; container: string };

function toDraft(ssh: SshAccess | null): Draft {
  return { host: ssh?.host ?? "", user: ssh?.user ?? "", port: ssh?.port ? String(ssh.port) : "", container: ssh?.container ?? "" };
}

function fromDraft(draft: Draft): SshAccess | null {
  const host = draft.host.trim();
  const rest = { user: draft.user.trim() || null, port: draft.port.trim() ? Number(draft.port) : null, container: draft.container.trim() || null };
  if (!host) {
    if (rest.user || rest.port || rest.container) throw new InputError("Enter the SSH host or alias.");
    return null;
  }
  return { host, ...rest };
}

/**
 * Configuration › Remote: the SSH address takeover commands use. Always the host
 * scope: it describes the machine that runs the agents.
 */
export function SshAccessSettings({ canEdit }: { canEdit: boolean }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchHostSshAccess()
      .then((ssh) => { if (!cancelled) setDraft(toDraft(ssh)); })
      .catch((err: unknown) => { if (!cancelled) setError(formatApiError(err)); });
    return () => { cancelled = true; };
  }, []);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      setDraft(toDraft(await saveHostSshAccess(fromDraft(draft))));
      setSaved(true);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const field = (key: keyof Draft, label: string, placeholder: string) => (
    <label className="k-field">
      <span className="k-label">{label}</span>
      <input
        className="k-input"
        value={draft?.[key] ?? ""}
        placeholder={placeholder}
        inputMode={key === "port" ? "numeric" : undefined}
        autoCapitalize="off"
        spellCheck={false}
        disabled={!draft || !canEdit}
        onChange={(event) => { setSaved(false); setDraft((current) => current ? { ...current, [key]: event.target.value } : current); }}
      />
    </label>
  );

  return (
    <section className="cfg__panel">
      <div>
        <h3>SSH for takeovers</h3>
        <p className="cfg__integration-help">How people reach the machine that runs the agents. It is only used to write the command; SSH access itself is set up outside Konductor.</p>
      </div>
      <div className="k-field-grid">
        {field("host", "Host or SSH alias", "agent-host.example.com")}
        {field("user", "User", "The account Konductor runs as")}
        {field("port", "Port", "22")}
        {field("container", "Container", "Only if Konductor runs in one")}
      </div>
      <ErrorNotice error={error} />
      {canEdit ? (
        <div className="k-actions">
          <button type="button" className="k-btn k-btn--primary" disabled={busy || !draft} onClick={() => void save()}>Save SSH access</button>
          {saved ? <span className="cfg__connected" role="status">Saved</span> : null}
        </div>
      ) : null}
    </section>
  );
}
