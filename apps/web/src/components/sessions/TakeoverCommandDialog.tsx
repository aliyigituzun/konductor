import { useCallback, useEffect, useState } from "react";
import type { TakeoverStatus, TakeoverTarget } from "@konductor/schema";
import { fetchTakeover, takeOverSession } from "../../lib/sessions.js";
import { formatApiError } from "../../lib/registry.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ErrorNotice } from "../ErrorNotice.js";
import { XIcon } from "../icons.js";
import { CopyButton } from "../agents/CopyButton.js";
import { environmentLabel } from "./timeline.js";
import "./Takeover.css";

interface TakeoverCommandDialogProps {
  sessionId: string;
  onClose: () => void;
  /** The handoff finished and the session now runs in tmux. */
  onStarted: () => void;
}

/**
 * Confirms a takeover, then shows the command that attaches to it. Opening it on a
 * session already in tmux only reads the command; nothing is restarted.
 */
export function TakeoverCommandDialog({ sessionId, onClose, onStarted }: TakeoverCommandDialogProps) {
  const [status, setStatus] = useState<TakeoverStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setStatus(await fetchTakeover(sessionId));
    } catch (err) {
      setError(formatApiError(err));
    }
  }, [sessionId]);

  useEffect(() => { void load(); }, [load]);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const { attach } = await takeOverSession(sessionId);
      setStatus({ state: "active", reason: null, hint: null, target: attach, attach });
    } catch (err) {
      setError(formatApiError(err));
      // The agent may have stopped or moved on; offer only what is still possible.
      setStatus(await fetchTakeover(sessionId).catch(() => null));
    } finally {
      setBusy(false);
      onStarted();
    }
  };

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <section className="k-dialog tko" role="dialog" aria-modal="true" aria-labelledby="takeover-title">
        <header className="k-dialog__header">
          <span id="takeover-title">{status?.state === "unavailable" ? "Takeover unavailable" : status?.state === "active" ? "Attach to the agent" : "Take over"}</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" disabled={busy} onClick={onClose}><XIcon /></button>
        </header>
        <TakeoverBody
          status={status}
          busy={busy}
          error={error}
          onStart={() => void start()}
          onRetry={() => void load()}
          onClose={onClose}
        />
      </section>
    </ModalBackdrop>
  );
}

interface TakeoverBodyProps {
  status: TakeoverStatus | null;
  busy: boolean;
  error: string | null;
  onStart: () => void;
  onRetry: () => void;
  onClose: () => void;
}

/** Everything under the dialog header, by state. */
export function TakeoverBody({ status, busy, error, onStart, onRetry, onClose }: TakeoverBodyProps) {
  if (!status) {
    return (
      <div className="k-dialog__body tko__body">
        {error ? <ErrorNotice error={error} onRetry={onRetry} /> : <p className="k-loading">Loading…</p>}
      </div>
    );
  }
  if (status.state === "unavailable") {
    return (
      <div className="k-dialog__body tko__body">
        <ErrorNotice error={error} />
        <p>{status.reason}</p>
        {status.hint ? <p className="tko__note">{status.hint}</p> : null}
        <div className="k-actions"><span className="k-spacer" /><button type="button" className="k-btn" onClick={onClose}>Close</button></div>
      </div>
    );
  }
  const { attach, target } = status;
  const sshHost = target.ssh?.host ?? target.execution_host.hostname;
  return (
    <div className="k-dialog__body tko__body">
      {attach ? null : (
        <p>The agent stops after its current turn, or in 30 seconds at most, and continues in a tmux terminal on {hostLabel(target)}. You can't message it here until you hand back.</p>
      )}
      <NetworkWarning />
      {attach?.ssh_command ? (
        <Command label="From your computer" command={attach.ssh_command} reminder={`Works only if your computer can reach ${sshHost} over SSH.`} />
      ) : null}
      {attach ? (
        <Command
          label={`In a shell ${insideContainer(target) ? "inside" : "on"} ${hostLabel(target)}`}
          command={attach.command}
          reminder={attach.ssh_command ? null : "Won't work on any other computer."}
        />
      ) : null}
      {target.ssh_problem ? <p className="tko__note">{SSH_PROBLEMS[target.ssh_problem]}</p> : null}
      <ErrorNotice error={error} />
      <div className="k-actions">
        <span className="k-spacer" />
        {attach ? <button type="button" className="k-btn" onClick={onClose}>Done</button> : (
          <>
            <button type="button" className="k-btn" disabled={busy} onClick={onClose}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy} onClick={onStart}>{busy ? "Waiting for the agent…" : "Start takeover"}</button>
          </>
        )}
      </div>
    </div>
  );
}

const SSH_PROBLEMS: Record<NonNullable<TakeoverTarget["ssh_problem"]>, string> = {
  not_configured: "No SSH command: this machine has no SSH address saved. An administrator can add one under Remote in the project space configuration.",
  container_unnamed: "No SSH command: Konductor runs in a container, and its name isn't saved. An administrator can add it under Remote in the project space configuration.",
};

/** Shown in every state, SSH configured or not: the dashboard cannot know what your computer can reach. */
function NetworkWarning() {
  return (
    <div className="tko__warning" role="note">
      <strong>Network access required</strong>
      <p>
        This command will not work from a personal computer that cannot reach the machine running the agent.
        The machine must be reachable over SSH: by LAN, VPN, a secure tunnel, or public access with the right
        forwarding and firewall rules. If it is behind NAT with no reachable route, SSH port forwarding, or
        tunnel, the command cannot connect. Konductor does not set up SSH for you.
      </p>
    </div>
  );
}

function Command({ label, command, reminder }: { label: string; command: string; reminder: string | null }) {
  return (
    <div className="tko__command">
      <span className="k-label">{label}</span>
      <code>{command}</code>
      <div className="tko__copy">
        <CopyButton text={command} className="k-btn k-btn--sm" />
        {reminder ? <span className="tko__note">{reminder}</span> : null}
      </div>
    </div>
  );
}

function insideContainer(target: TakeoverTarget): boolean {
  return target.execution_host.containerized;
}

function hostLabel(target: TakeoverTarget): string {
  const { hostname, kind, environment } = target.execution_host;
  // Inside a container the hostname is a generated id, which tells an operator nothing.
  const host = insideContainer(target) ? target.ssh?.container ? `the ${target.ssh.container} container` : "the Konductor container" : hostname;
  return kind === "environment" ? `${host} (agent in ${environmentLabel(environment)})` : host;
}
