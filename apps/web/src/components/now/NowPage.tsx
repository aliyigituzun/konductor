import React, { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { ApprovalRequest, EnvironmentKind, Session } from "@konductor/schema";
import type { Decision, KonductorConfig, StatusSnapshot, UpdateEntry } from "../../lib/types.js";
import { fetchAssetWorkspace, fetchUsageReport, formatApiError, type AssetWorkspaceData, type UsageReport } from "../../lib/registry.js";
import { resolveApproval } from "../../lib/approvals.js";
import { adapterLabel, clockLabel, currentPhaseTitle, firstName, listWords, plural, sinceLabel, timeAgo } from "../../lib/labels.js";
import { toast } from "../../lib/toast.js";
import { environmentLabel } from "../sessions/timeline.js";
import { useSessionStream } from "../sessions/useSessionStream.js";
import { DecisionDialog } from "../decisions/DecisionDialog.js";
import { DecisionsPanel } from "../decisions/DecisionsPanel.js";
import { UpdatesFeed } from "../UpdatesFeed.js";
import { ChevronRightIcon } from "../icons.js";
import { StatusGlyph } from "../StatusGlyph.js";
import {
  MAX_LANES,
  approvalAction,
  approvalEvidence,
  approvalTitle,
  axisTicks,
  isLive,
  laneMarks,
  laneSessions,
  laneState,
  laneStatusLine,
  phaseSegments,
  scoreWindow,
  type ScoreWindow,
} from "./score.js";
import "./Now.css";

export interface NowPageProps {
  projectId: string;
  snap: StatusSnapshot | null;
  config: KonductorConfig | null;
  decisions: Decision[];
  updates: UpdateEntry[];
  /** Null when the host has no session API. */
  sessions: Session[] | null;
  /** Pending approval requests; null when the host has none. */
  approvals: ApprovalRequest[] | null;
  environments: Map<string, EnvironmentKind>;
  currentUser: { id: string; display_name: string } | null;
  assetsEnabled: boolean;
  /** The Usage module is on: show this month's spend. */
  usageEnabled: boolean;
  onOpenSession: (sessionId: string) => void;
  onReviewApproval: (approvalId: string) => void;
  onStartAgent: () => void;
  onChanged: () => Promise<void>;
  onApprovalsChanged: () => void;
}

/**
 * Now: what needs a person, then what is running, then history. One memorable
 * element, the score; everything around it stays quiet.
 */
export function NowPage(props: NowPageProps) {
  const { snap } = props;
  if (!snap) {
    return (
      <div className="k-sheetpage">
        <h1 className="k-display">{currentPhaseTitle(snap) || "Nothing reported yet"}</h1>
        <p className="k-section-empty">Agents report status through Konductor's MCP server. Start one from a to-do, or run <code>konductor mcp serve</code>.</p>
      </div>
    );
  }
  return (
    <div className="k-sheetpage now">
      <PhaseHeader snap={snap} />
      {/* Needs you runs down the right; the left column stacks so a long
          queue there does not leave empty space beside it. */}
      <div className="now__body">
        <div className="now__grid">
          <RunningNow {...props} />
          <NeedsYou {...props} />
          <Latest updates={props.updates} dependencies={snap.issues.external_dependencies} />
          {props.assetsEnabled ? <NewAssets projectId={props.projectId} /> : null}
          {props.usageEnabled ? <UsageCard projectId={props.projectId} /> : null}
        </div>
      </div>
      <History {...props} />
    </div>
  );
}

/** Everything older: the full update feed and every decision, closed by default. */
function History({ projectId, snap, config, decisions, updates, onChanged }: NowPageProps) {
  return (
    <div className="now__history">
      <details className="k-section">
        <summary className="k-section__header k-section__summary">
          <ChevronRightIcon className="k-chevron" />
          All updates
          <span className="k-section__count">{updates.length}</span>
        </summary>
        <div className="k-section__body"><UpdatesFeed updates={updates} /></div>
      </details>
      <DecisionsPanel projectId={projectId} decisions={decisions} snap={snap} config={config} onChanged={onChanged} />
    </div>
  );
}

// ---- 4.1 phase header ------------------------------------------------------------

function PhaseHeader({ snap }: { snap: StatusSnapshot }) {
  const segments = phaseSegments(snap);
  const title = currentPhaseTitle(snap) || snap.project.name;
  return (
    <section className="now__head">
      <div className="now__head-text">
        <h1 className="k-display">{title}</h1>
        {snap.status.summary ? <p className="k-lede">{snap.status.summary}</p> : null}
      </div>
      {segments.length > 0 ? (
        <div className="now__phases" role="img" aria-label={`Phases: ${segments.map((segment) => `${segment.title} ${segment.caption.toLowerCase()}`).join(", ")}`}>
          <div className="now__bar">
            {segments.map((segment) => (
              <div key={segment.id} className={`now__seg now__seg--${segment.tone}`} style={{ flex: segment.weight }}>
                <div className="now__seg-fill" style={{ width: `${Math.round(segment.fill * 100)}%` }} />
              </div>
            ))}
          </div>
          <div className="now__bar now__bar--labels">
            {segments.map((segment) => (
              <div key={segment.id} style={{ flex: segment.weight }} className="now__seg-label">
                <div className="now__seg-title">{segment.title}</div>
                <div className="k-small">{segment.caption}</div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

// ---- 4.2 running now (the score) -------------------------------------------------

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function RunningNow({ sessions, environments, currentUser, onOpenSession, onStartAgent }: NowPageProps) {
  const now = useNow(30_000);
  const [showAll, setShowAll] = useState(false);
  const range = useMemo(() => scoreWindow(sessions ?? [], now), [sessions, now]);
  const lanes = useMemo(() => laneSessions(sessions ?? [], range), [sessions, range]);
  const visible = showAll ? lanes : lanes.slice(0, MAX_LANES);
  const live = lanes.filter(isLive);
  const waiting = lanes.filter((session) => session.waiting_approval || session.status === "blocked").length;

  if (sessions === null) return null;
  if (lanes.length === 0) {
    return (
      <section className="now__score now__score--empty" aria-labelledby="now-running">
        <h2 id="now-running" className="k-title">Running now</h2>
        <p className="k-section-empty">
          No agents running. Start one from a to-do, or{" "}
          <button type="button" className="k-btn k-btn--sm" onClick={onStartAgent}>Start an agent</button>
        </p>
      </section>
    );
  }

  return (
    <section className="now__score k-section" aria-labelledby="now-running">
      <div className="now__sheet-head">
        <h2 id="now-running" className="k-title">Running now</h2>
        <span className="k-quiet">
          {plural(live.length, "agent")}{waiting > 0 ? `, ${waiting} waiting on you` : ""}
        </span>
      </div>
      <div className="now__axis" aria-hidden="true">
        <div />
        <div className="now__axis-track">
          {axisTicks(range).map((tick, index) => (
            // On a narrow track only every other tick fits, and none close to "Now".
            <span key={tick.at} data-crowded={index % 2 === 1 || tick.x > 0.72 ? "" : undefined} style={{ left: `${tick.x * 100}%` }}>{tick.label}</span>
          ))}
          <span className="now__axis-now">Now</span>
        </div>
      </div>
      <ul className="now__lanes">
        {visible.map((session) => (
          <Lane
            key={session.id}
            session={session}
            range={range}
            environment={session.environment_id ? environments.get(session.environment_id) ?? null : null}
            currentUser={currentUser}
            onOpen={() => onOpenSession(session.id)}
          />
        ))}
      </ul>
      {lanes.length > MAX_LANES ? (
        <button type="button" className="k-link now__more" onClick={() => setShowAll((current) => !current)}>
          {showAll ? "Show fewer" : `Show ${lanes.length - MAX_LANES} more`}
        </button>
      ) : null}
      <div className="now__legend" aria-hidden="true">
        <span><StatusGlyph kind="commit" size={10} />Commit</span>
        <span><i className="now__legend-tick" />Tool call</span>
        <span><StatusGlyph kind="approval" size={10} />Needs approval</span>
        <span><StatusGlyph kind="working" size={10} />Working</span>
      </div>
    </section>
  );
}

function Lane({ session, range, environment, currentUser, onOpen }: {
  session: Session;
  range: ScoreWindow;
  environment: EnvironmentKind | null;
  currentUser: NowPageProps["currentUser"];
  onOpen: () => void;
}) {
  const stream = useSessionStream(session.id);
  const current = stream.session ?? session;
  const marks = useMemo(() => laneMarks(current, stream.events, range), [current, stream.events, range]);
  const state = laneState(current, marks);
  const status = laneStatusLine(current, marks);
  const who = current.owner_user_id && currentUser && current.owner_user_id === currentUser.id ? firstName(currentUser.display_name) : "";
  const adapter = adapterLabel(current.adapter_id);
  const where = environment ? `${adapter} in ${environmentLabel(environment)}` : adapter;
  const byline = [who, where].filter(Boolean).join(", ");
  const label = [current.title, byline, `${state === "waiting" ? "waiting: " : ""}${status.charAt(0).toLowerCase()}${status.slice(1)}`].filter(Boolean).join(", ");
  const working = state === "working";

  return (
    <li className={`now__lane${working ? " now__lane--working" : ""}`} aria-label={label}>
      <button type="button" className="now__lane-label" onClick={onOpen}>
        <span className="now__lane-title">{current.title}</span>
        {byline ? <span className="k-small">{byline}</span> : null}
        <span className={`now__lane-state now__lane-state--${state}`}>{status}</span>
      </button>
      <div className="now__lane-track" aria-hidden="true" onClick={onOpen}>
        {marks.segments.map((segment, index) => (
          <React.Fragment key={index}>
            {working && segment.to === 1 ? <div className="now__band" style={{ left: `${segment.from * 100}%`, width: `${(segment.to - segment.from) * 100}%` }} /> : null}
            <div className="now__track" style={{ left: `${segment.from * 100}%`, width: `${Math.max(segment.to - segment.from, 0.002) * 100}%` }} />
          </React.Fragment>
        ))}
        {marks.ticks.map((x, index) => <div key={`t${index}`} className="now__tick now__mark" style={{ left: `${x * 100}%` }} />)}
        {marks.commits.map((commit, index) => <div key={`c${index}`} className="now__commit now__mark" style={{ left: `${commit.x * 100}%` }} title={commit.label} />)}
        {marks.failures.map((failure, index) => <div key={`f${index}`} className="now__failure now__mark" style={{ left: `${failure.x * 100}%` }} title={failure.label} />)}
        {marks.approvals.map((approval, index) => <div key={`a${index}`} className="now__approval now__mark" style={{ left: `${approval.x * 100}%` }} title={approval.label} />)}
        <div className="now__nowline" />
        {marks.working ? <div className="now__working now__mark" /> : null}
      </div>
    </li>
  );
}

// ---- 4.3 needs you ---------------------------------------------------------------

function NeedsYou({ projectId, snap, config, decisions, approvals, currentUser, onReviewApproval, onChanged, onApprovalsChanged }: NowPageProps) {
  const [openDecision, setOpenDecision] = useState<Decision | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const pending = [...(approvals ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const open = decisions.filter((decision) => decision.status === "open").sort((a, b) => a.created_at.localeCompare(b.created_at));
  const blockers = [...(snap?.issues.blockers ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const count = pending.length + open.length + blockers.length;
  const todos = snap?.todos ?? [];

  async function deny(approval: ApprovalRequest) {
    setBusy(approval.id);
    try {
      await resolveApproval(approval.id, { decision: "deny" });
      toast("Denied");
      onApprovalsChanged();
    } catch (error) {
      toast(formatApiError(error), "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section id="needs" className="now__needs k-section" aria-labelledby="now-needs">
      <div className="now__sheet-head">
        <h2 id="now-needs" className="k-title">Needs you</h2>
        {count > 0 ? <span className="k-quiet">{count}</span> : null}
      </div>
      {count === 0 ? <p className="k-section-empty now__needs-empty">Nothing needs you right now.</p> : null}
      <ul className="now__needs-list">
        {pending.map((approval) => {
          const forWhom = approval.on_behalf_of_user_id && currentUser && approval.on_behalf_of_user_id === currentUser.id
            ? "you"
            : approval.requested_by.label ?? "";
          const evidence = approvalEvidence(approval);
          const meta = [forWhom ? `For ${forWhom}, ${timeAgo(approval.created_at)}.` : `${capitalize(timeAgo(approval.created_at))}.`, evidence ? `${capitalize(evidence)}.` : ""].filter(Boolean).join(" ");
          return (
            <li key={approval.id} className="now__need">
              <StatusGlyph kind="approval" label="Approval" />
              <div>
                <div className="now__need-title">{approvalTitle(approval)}</div>
                <div className="now__need-meta">{meta}</div>
                <div className="now__need-actions">
                  <button type="button" className="k-btn k-btn--primary k-btn--lg" onClick={() => onReviewApproval(approval.id)}>{approvalAction(approval)}</button>
                  <button type="button" className="k-btn k-btn--lg" disabled={busy === approval.id} onClick={() => void deny(approval)}>Deny</button>
                </div>
              </div>
            </li>
          );
        })}
        {open.map((decision) => {
          const linked = new Set(decision.feature_item_ids);
          const holds = todos.filter((todo) => todo.status !== "done" && (todo.related_feature_item_ids.some((id) => linked.has(id)) || (todo.feature_item_id ? linked.has(todo.feature_item_id) : false))).length;
          const raisedBy = decision.owner ?? (decision.source === "agent" ? "an agent" : "");
          const meta = [raisedBy ? `Raised by ${raisedBy}.` : "", holds > 0 ? `Holds up ${plural(holds, "to-do")}.` : ""].filter(Boolean).join(" ");
          return (
            <li key={decision.id} className="now__need">
              <StatusGlyph kind="decision" label="Decision" />
              <div>
                <div className="now__need-title">{decision.question || decision.title}</div>
                {meta ? <div className="now__need-meta">{meta}</div> : null}
                <div className="now__need-actions">
                  <button type="button" className="k-btn k-btn--lg now__decide" onClick={() => setOpenDecision(decision)}>Decide</button>
                </div>
              </div>
            </li>
          );
        })}
        {blockers.map((blocker) => {
          const since = sinceLabel(blocker.created_at);
          const meta = [
            blocker.owner ? `${blocker.owner} since ${since}.` : since ? `Since ${since}.` : "",
            blocker.unblock_condition ? `${capitalize(blocker.unblock_condition.replace(/\.$/, ""))}.` : "",
          ].filter(Boolean).join(" ");
          return (
            <li key={blocker.id} className="now__need">
              <StatusGlyph kind="blocker" label="Blocker" />
              <div>
                <div className="now__need-title">{blocker.summary}</div>
                {meta ? <div className="now__need-meta">{meta}</div> : null}
              </div>
            </li>
          );
        })}
      </ul>
      {openDecision ? (
        <DecisionDialog
          key={openDecision.id}
          projectId={projectId}
          decision={openDecision}
          snap={snap}
          config={config}
          onClose={() => setOpenDecision(null)}
          onChanged={onChanged}
        />
      ) : null}
    </section>
  );
}

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

// ---- 4.4 latest and new assets ---------------------------------------------------

function Latest({ updates, dependencies }: { updates: UpdateEntry[]; dependencies: StatusSnapshot["issues"]["external_dependencies"] }) {
  const latest = [...updates].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 5);
  const waiting = dependencies.filter((dependency) => dependency.status !== "resolved");
  return (
    <section className="now__latest" aria-labelledby="now-latest">
      <h2 id="now-latest" className="k-title">Latest</h2>
      {latest.length === 0 ? (
        <p className="k-section-empty">Nothing has happened yet. Updates from agents and people show up here.</p>
      ) : (
        <ol className="now__feed">
          {latest.map((update) => (
            <li key={update.id}>
              <time dateTime={update.at} className="now__feed-time">{clockLabel(update.at)}</time>
              <span>{update.message}</span>
            </li>
          ))}
        </ol>
      )}
      {waiting.length > 0 ? (
        <p className="k-small now__deps">Waiting on others: {listWords(waiting.map((dependency) => dependency.summary.replace(/\.$/, "")))}.</p>
      ) : null}
    </section>
  );
}

function NewAssets({ projectId }: { projectId: string }) {
  const [data, setData] = useState<AssetWorkspaceData | null>(null);
  useEffect(() => {
    let live = true;
    void fetchAssetWorkspace(projectId).then((next) => { if (live) setData(next); }).catch(() => {});
    return () => { live = false; };
  }, [projectId]);
  if (!data || !data.settings.enabled) return null;
  const recent = [...data.library.assets].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 4);
  const waiting = data.library.assets.reduce((total, asset) => total + asset.variations.filter((variation) => variation.approval === "pending").length, 0);
  return (
    <section className="now__assets" aria-labelledby="now-assets">
      <div className="now__assets-head">
        <h2 id="now-assets" className="k-title">New assets</h2>
        <Link to={`/project/${encodeURIComponent(projectId)}?tab=assets`} className="now__link">Open library</Link>
      </div>
      {recent.length === 0 ? (
        <p className="k-section-empty">No assets yet.</p>
      ) : (
        <>
          <div className="now__thumbs">
            {recent.map((asset) => {
              const variation = asset.variations.find((item) => item.used) ?? asset.variations[0];
              const image = variation?.media_type.startsWith("image/");
              return (
                <div key={asset.id} className="now__thumb" title={asset.name}>
                  {variation && image
                    ? <img src={`/api/project/${encodeURIComponent(projectId)}/assets/items/${encodeURIComponent(asset.id)}/variations/${encodeURIComponent(variation.id)}/content`} alt="" />
                    : <span>{(variation?.file_name.split(".").pop() ?? "").toUpperCase()}</span>}
                </div>
              );
            })}
          </div>
          <p className="k-small now__assets-line">
            {listWords(recent.map((asset) => asset.name))}.{waiting > 0 ? ` ${waiting} waiting for approval.` : ""}
          </p>
        </>
      )}
    </section>
  );
}

/** The Usage module's Now card: this month's spend, and the budget when one is set. */
function UsageCard({ projectId }: { projectId: string }) {
  const [report, setReport] = useState<UsageReport | null>(null);
  useEffect(() => {
    let live = true;
    void fetchUsageReport(projectId).then((next) => { if (live) setReport(next); }).catch(() => {});
    return () => { live = false; };
  }, [projectId]);
  if (!report) return null;
  const { totals, budget } = report;
  const month = new Date(`${report.period}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });
  const spent = formatUsd(totals.cost_usd);
  const share = budget.monthly_usd ? Math.min(1, totals.cost_usd / budget.monthly_usd) : null;
  return (
    <section className="now__usage" aria-labelledby="now-usage">
      <div className="now__assets-head">
        <h2 id="now-usage" className="k-title">Usage in {month}</h2>
        <Link to={`/project/${encodeURIComponent(projectId)}?tab=agents`} className="now__link">Sessions</Link>
      </div>
      <p className="now__usage-figure">
        <span className="now__usage-spent">{spent}</span>
        {budget.monthly_usd !== null ? <span className="k-small"> of {formatUsd(budget.monthly_usd)}</span> : null}
      </p>
      {share !== null ? (
        <div className={`now__usage-bar now__usage-bar--${budget.state}`} role="meter" aria-valuemin={0} aria-valuemax={1} aria-valuenow={share} aria-label="Budget used">
          <span style={{ width: `${Math.round(share * 100)}%` }} />
        </div>
      ) : null}
      <p className="k-small now__assets-line">
        {totals.sessions === 1 ? "1 session" : `${totals.sessions} sessions`}, {formatTokens(totals.input_tokens + totals.output_tokens)} tokens
        {totals.sessions_without_cost > 0 ? `. ${totals.sessions_without_cost} reported no cost.` : "."}
      </p>
    </section>
  );
}

function formatUsd(value: number): string {
  return value.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: value < 100 ? 2 : 0 });
}

function formatTokens(value: number): string {
  return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(value);
}
