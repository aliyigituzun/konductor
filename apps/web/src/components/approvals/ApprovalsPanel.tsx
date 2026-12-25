import { useCallback, useEffect, useState } from "react";
import {
  ActionClassSchema,
  AgentPolicyRuleSchema,
  DEFAULT_ACTION_TIERS,
  FIXED_T3_CLASSES,
  type ActionClass,
  type AgentPolicySettings,
  type ApprovalGrantScope,
  type ApprovalRequest,
  type ApprovalTier,
} from "@konductor/schema";
import { formatApiError } from "../../lib/registry.js";
import { fetchAgentPolicy, listApprovals, resolveApproval, saveAgentPolicy } from "../../lib/approvals.js";
import { launchRequest } from "../../lib/launch.js";
import { timeUntil } from "../../lib/labels.js";
import { isMissingRoute } from "../../lib/sessions.js";
import { relativeTime } from "../../styles/ui.js";
import { ChevronRightIcon, PlusIcon } from "../icons.js";
import "./Approvals.css";
import { ErrorNotice } from "../ErrorNotice.js";

const CLASSES = ActionClassSchema.options;
const TIERS: ApprovalTier[] = ["T0", "T1", "T2", "T3"];
const SCOPES: Array<{ id: ApprovalGrantScope; label: string }> = [
  { id: "once", label: "Once" },
  { id: "session", label: "This session" },
  { id: "rule", label: "Always" },
];

function statusTag(approval: ApprovalRequest): string {
  if (approval.status === "approved") return "k-tag apr__tag--success";
  if (approval.status === "denied") return "k-tag apr__tag--danger";
  if (approval.status === "pending") return "k-tag apr__tag--warning";
  return "k-tag";
}

interface ApprovalsPanelProps {
  projectId: string;
  /** Deep link from `konductor approvals approve <id>` or a session banner. */
  focusId: string | null;
  onOpenSession: (sessionId: string) => void;
}

export function ApprovalsPanel({ projectId, focusId, onOpenSession }: ApprovalsPanelProps) {
  const [pending, setPending] = useState<ApprovalRequest[] | null>(null);
  const [history, setHistory] = useState<ApprovalRequest[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const all = await listApprovals({ project_id: projectId });
      setPending(all.filter((approval) => approval.status === "pending"));
      setHistory(all.filter((approval) => approval.status !== "pending").slice(0, 50));
      setUnavailable(false);
    } catch (err) {
      if (isMissingRoute(err)) setUnavailable(true);
      else setError(formatApiError(err));
      setPending([]);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (!focusId || pending === null) return;
    document.getElementById(`approval-${focusId}`)?.scrollIntoView({ block: "center" });
  }, [focusId, pending]);

  const resolve = async (approval: ApprovalRequest, decision: "approve" | "deny", scope: ApprovalGrantScope, reason: string) => {
    setBusyId(approval.id);
    setError(null);
    try {
      await resolveApproval(approval.id, { decision, grant_scope: scope, ...(reason.trim() ? { reason: reason.trim() } : {}) });
      await load();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  if (unavailable) return <p className="k-empty apr__empty">Approvals are not available on this host.</p>;

  const focused = focusId ? history.find((approval) => approval.id === focusId) : null;

  return (
    <div className="apr">
      <ErrorNotice error={error} />
      {focused ? (
        <div className="k-callout">{focused.id} is {focused.status}{focused.resolved_by_label ? ` (${focused.resolved_by_label})` : ""}</div>
      ) : null}

      <section className="k-section">
        <div className="k-section__header">
          Waiting<span className="k-section__count">{pending?.length ?? 0}</span>
        </div>
        <div className="k-section__body k-section__body--flush">
          {pending === null ? <p className="k-loading apr__empty">Loading…</p> : pending.length === 0 ? <p className="k-empty apr__empty">Nothing waiting</p> : pending.map((approval) => (
            <PendingRow
              key={approval.id}
              approval={approval}
              focused={approval.id === focusId}
              busy={busyId === approval.id}
              onResolve={(decision, scope, reason) => void resolve(approval, decision, scope, reason)}
              onOpenSession={onOpenSession}
            />
          ))}
        </div>
      </section>

      <details className="k-section">
        <summary className="k-section__header k-section__summary">
          <ChevronRightIcon className="k-chevron" />
          History<span className="k-section__count">{history.length}</span>
        </summary>
        <div className="k-section__body k-section__body--flush">
          {history.length === 0 ? <p className="k-empty apr__empty">No decisions yet</p> : history.map((approval) => (
            <article key={approval.id} id={`approval-${approval.id}`} className={`apr__row${approval.id === focusId ? " apr__row--focus" : ""}`}>
              <div className="apr__main">
                <div className="apr__headline">
                  <span className={statusTag(approval)}>{approval.status}</span>
                  <span className="k-tag">{approval.tier}</span>
                  <code className="apr__class">{approval.class}</code>
                  <span className="k-truncate">{approval.summary}</span>
                </div>
                <div className="apr__meta">
                  <span>{approval.requested_by.label ?? approval.requested_by.kind}</span>
                  {approval.resolved_by_label ? <span>→ {approval.resolved_by_label}</span> : null}
                  {approval.self_approved ? <span className="k-tag apr__tag--warning">Self-approved</span> : null}
                  {approval.grant_scope && approval.grant_scope !== "once" && approval.status === "approved" ? <span>{SCOPES.find((scope) => scope.id === approval.grant_scope)?.label}</span> : null}
                  {approval.execution ? <span className={approval.execution.ok ? "apr__ok" : "apr__fail"}>{approval.execution.detail}</span> : null}
                  {approval.reason ? <span>{approval.reason}</span> : null}
                  <span>{relativeTime(approval.resolved_at ?? approval.created_at)}</span>
                </div>
              </div>
            </article>
          ))}
        </div>
      </details>

      <PolicyEditor projectId={projectId} />
    </div>
  );
}

function PendingRow({ approval, focused, busy, onResolve, onOpenSession }: {
  approval: ApprovalRequest;
  focused: boolean;
  busy: boolean;
  onResolve: (decision: "approve" | "deny", scope: ApprovalGrantScope, reason: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const [scope, setScope] = useState<ApprovalGrantScope>("once");
  const [reason, setReason] = useState("");
  const scopes = SCOPES.filter((item) => item.id !== "session" || approval.origin === "harness_prompt" || approval.origin === "budget");
  return (
    <article id={`approval-${approval.id}`} className={`apr__row${focused ? " apr__row--focus" : ""}`}>
      <div className="apr__main">
        <div className="apr__headline">
          <span className={`k-tag${approval.tier === "T2" ? " apr__tag--warning" : ""}`}>{approval.tier}</span>
          <code className="apr__class">{approval.class}</code>
          <strong className="k-truncate">{approval.summary}</strong>
        </div>
        <div className="apr__meta">
          <span>{approval.requested_by.label ?? approval.requested_by.kind}</span>
          {approval.session_id ? <button type="button" className="k-link" onClick={() => onOpenSession(approval.session_id!)}>Session</button> : null}
          {approval.provenance.map((item, index) => <span key={index} className="k-tag">{item.source}</span>)}
          <span>{relativeTime(approval.created_at)}</span>
          <span>Expires {timeUntil(approval.expires_at)}</span>
        </div>
        {approval.origin === "launch" ? (
          <>
            <p className="apr__prompt">{launchRequest(approval).prompt}</p>
            <details>
              <summary className="apr__raw">Full request</summary>
              <pre className="apr__payload">{JSON.stringify(approval.payload, null, 2)}</pre>
            </details>
          </>
        ) : <pre className="apr__payload">{JSON.stringify(approval.payload, null, 2)}</pre>}
      </div>
      <div className="apr__actions">
        <input className="k-input apr__reason" placeholder="Reason" aria-label="Reason" value={reason} onChange={(event) => setReason(event.target.value)} />
        <select className="k-select apr__scope" aria-label="Grant" value={scope} onChange={(event) => setScope(event.target.value as ApprovalGrantScope)}>
          {scopes.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <button type="button" className="k-btn k-btn--sm k-btn--primary" disabled={busy} onClick={() => onResolve("approve", scope, reason)}>Approve</button>
        <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={() => onResolve("deny", scope, reason)}>Deny</button>
      </div>
    </article>
  );
}

function money(value: number | null): string {
  return value === null ? "" : String(value);
}

function parseMoney(value: string): number | null {
  const parsed = Number(value);
  return value.trim() && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function PolicyEditor({ projectId }: { projectId: string }) {
  const [policy, setPolicy] = useState<AgentPolicySettings | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newClass, setNewClass] = useState<ActionClass>("git.push.branch");
  const [newTier, setNewTier] = useState<ApprovalTier>("T0");
  const [newTarget, setNewTarget] = useState("");

  useEffect(() => {
    fetchAgentPolicy(projectId).then(setPolicy).catch((err) => setError(formatApiError(err)));
  }, [projectId]);

  if (!policy) return error ? <ErrorNotice error={error} /> : null;

  const update = (next: AgentPolicySettings) => {
    setPolicy(next);
    setDirty(true);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      setPolicy(await saveAgentPolicy(projectId, policy));
      setDirty(false);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  };
  const addRule = () => {
    const rule = AgentPolicyRuleSchema.parse({
      id: `rule-${Date.now().toString(36)}`,
      classes: [newClass],
      target: newTarget.trim() || null,
      tier: newTier,
    });
    update({ ...policy, rules: [...policy.rules, rule] });
    setNewTarget("");
  };

  return (
    <details className="k-section">
      <summary className="k-section__header k-section__summary">
        <ChevronRightIcon className="k-chevron" />
        Policy
        <span className="k-spacer" />
        {dirty ? (
          <button type="button" className="k-btn k-btn--sm k-btn--primary" disabled={busy} onClick={(event) => { event.preventDefault(); void save(); }}>
            {busy ? "Saving…" : "Save"}
          </button>
        ) : null}
      </summary>
      <div className="k-section__body apr__policy">
        <ErrorNotice error={error} />
        <div className="apr__allow-all">
          <label className="k-check">
            <input type="checkbox" checked={policy.allow_everything} onChange={(event) => update({ ...policy, allow_everything: event.target.checked })} />
            <strong>Allow everything</strong>
          </label>
          <span className="k-hint">
            {policy.allow_everything
              ? "Agents don't ask for approval: commands, launches on this machine, branch pushes, PRs and external writes all go through. Rules set to T3 still deny."
              : "Agents ask before actions the tiers below gate."}
            {" "}Reading secrets, pushing to protected branches, changing their own policy and going over a budget stay blocked.
          </span>
        </div>
        <div className="k-field-grid apr__grid">
          <label className="k-field">
            <span className="k-label">Session budget $</span>
            <input className="k-input" inputMode="decimal" value={money(policy.budgets.session_usd)} onChange={(event) => update({ ...policy, budgets: { ...policy.budgets, session_usd: parseMoney(event.target.value) } })} />
          </label>
          <label className="k-field">
            <span className="k-label">Member daily $</span>
            <input className="k-input" inputMode="decimal" value={money(policy.budgets.member_daily_usd)} onChange={(event) => update({ ...policy, budgets: { ...policy.budgets, member_daily_usd: parseMoney(event.target.value) } })} />
          </label>
          <label className="k-field">
            <span className="k-label">Project monthly $</span>
            <input className="k-input" inputMode="decimal" value={money(policy.budgets.project_monthly_usd)} onChange={(event) => update({ ...policy, budgets: { ...policy.budgets, project_monthly_usd: parseMoney(event.target.value) } })} />
          </label>
          <label className="k-field">
            <span className="k-label">Inline wait (s)</span>
            <input className="k-input" type="number" min={10} max={3600} value={policy.inline_timeout_seconds} onChange={(event) => update({ ...policy, inline_timeout_seconds: Math.min(3600, Math.max(10, Number(event.target.value) || 300)) })} />
          </label>
          <label className="k-field">
            <span className="k-label">Expiry (h)</span>
            <input className="k-input" type="number" min={1} max={720} value={policy.expiry_hours} onChange={(event) => update({ ...policy, expiry_hours: Math.min(720, Math.max(1, Number(event.target.value) || 24)) })} />
          </label>
        </div>
        <label className="k-check">
          <input type="checkbox" checked={policy.forbid_rules_for_customer_work} onChange={(event) => update({ ...policy, forbid_rules_for_customer_work: event.target.checked })} />
          No "Always" for customer-review work
        </label>

        <table className="k-table apr__rules">
          <thead>
            <tr><th>Classes</th><th>Target</th><th>Tier</th><th>Note</th><th /></tr>
          </thead>
          <tbody>
            {policy.rules.length === 0 ? (
              <tr><td colSpan={5} className="k-empty">Defaults</td></tr>
            ) : policy.rules.map((rule, index) => (
              <tr key={rule.id}>
                <td>{rule.classes.length ? rule.classes.join(", ") : "All"}</td>
                <td>{rule.target ?? ""}</td>
                <td>
                  <select className="k-select" aria-label="Tier" value={rule.tier} onChange={(event) => update({ ...policy, rules: policy.rules.map((item, at) => at === index ? { ...item, tier: event.target.value as ApprovalTier } : item) })}>
                    {TIERS.map((tier) => <option key={tier} value={tier}>{tier}</option>)}
                  </select>
                </td>
                <td className="k-truncate">{rule.note}</td>
                <td>
                  <button type="button" className="k-btn k-btn--sm k-btn--danger" onClick={() => update({ ...policy, rules: policy.rules.filter((_, at) => at !== index) })}>Remove</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="apr__add">
          <select className="k-select" aria-label="Class" value={newClass} onChange={(event) => setNewClass(event.target.value as ActionClass)}>
            {CLASSES.filter((item) => !FIXED_T3_CLASSES.includes(item)).map((item) => <option key={item} value={item}>{item} ({DEFAULT_ACTION_TIERS[item]})</option>)}
          </select>
          <input className="k-input" placeholder="Target, e.g. agent/*" aria-label="Target" value={newTarget} onChange={(event) => setNewTarget(event.target.value)} />
          <select className="k-select" aria-label="Tier" value={newTier} onChange={(event) => setNewTier(event.target.value as ApprovalTier)}>
            {TIERS.map((tier) => <option key={tier} value={tier}>{tier}</option>)}
          </select>
          <button type="button" className="k-btn k-btn--sm" onClick={addRule}><PlusIcon /> Rule</button>
        </div>
      </div>
    </details>
  );
}
