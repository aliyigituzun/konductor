import type { ApprovalRequest } from "@konductor/schema";
import { isAuthenticationRequired } from "@konductor/store";
import { fmt, relativeTime, table } from "../ui/format.js";
import { call, client, fail, positionals, project, type Client } from "./session.js";

/**
 * `konductor approvals list|show|approve|deny`.
 *
 * Reading works locally or on a remote with the member's own token. Resolving is a
 * person's act: with sign-in on, the CLI opens the request in the dashboard, where
 * the browser session confirms who decides, and waits for the outcome. Only a local
 * instance without sign-in resolves directly.
 */

const USAGE = [
  "Usage:",
  "  konductor approvals list [--all] [--project <id>] [--remote <name>]",
  "  konductor approvals show <id>",
  "  konductor approvals approve <id> [--scope once|session|rule] [--reason <text>]",
  "  konductor approvals deny <id> [--reason <text>]",
].join("\n");

function option(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? null : null;
}

function statusLabel(status: ApprovalRequest["status"]): string {
  switch (status) {
    case "pending": return fmt.yellow(status);
    case "approved": return fmt.green(status);
    case "denied": return fmt.red(status);
    default: return fmt.dim(status);
  }
}

async function list(c: Client, args: string[]): Promise<void> {
  const query = new URLSearchParams({ project_id: decodeURIComponent(project(c)) });
  if (!args.includes("--all")) query.set("status", "pending");
  const { approvals } = await call<{ approvals: ApprovalRequest[] }>(c, "GET", `/approvals?${query}`);
  if (approvals.length === 0) {
    console.log(fmt.dim(args.includes("--all") ? "No approval requests." : "Nothing waiting for approval."));
    return;
  }
  console.log(table(
    approvals.map((approval) => [
      approval.id,
      approval.tier,
      approval.class,
      statusLabel(approval.status),
      relativeTime(approval.created_at),
      approval.summary.slice(0, 70),
    ]),
    ["ID", "TIER", "CLASS", "STATUS", "REQUESTED", "SUMMARY"],
  ));
}

async function show(c: Client, id: string): Promise<ApprovalRequest> {
  const { approval, can_resolve, reason } = await call<{ approval: ApprovalRequest; can_resolve?: boolean; reason?: string | null }>(
    c, "GET", `/approvals/${encodeURIComponent(id)}`,
  );
  console.log(`${fmt.bold(approval.id)}  ${statusLabel(approval.status)}  ${approval.tier} ${approval.class}`);
  console.log(`  ${approval.summary}`);
  console.log(`  ${fmt.dim("requested by")} ${approval.requested_by.label ?? approval.requested_by.kind} ${fmt.dim(relativeTime(approval.created_at))}`);
  if (approval.session_id) console.log(`  ${fmt.dim("session")} ${approval.session_id}`);
  console.log(`  ${fmt.dim("expires")} ${approval.expires_at}`);
  console.log(`  ${fmt.dim("payload")} ${JSON.stringify(approval.payload)}`);
  if (approval.provenance.length > 0) {
    console.log(`  ${fmt.dim("provenance")} ${approval.provenance.map((item) => `${item.source}${item.ref ? `:${item.ref}` : ""}`).join(", ")}`);
  }
  if (approval.resolved_at) {
    console.log(`  ${fmt.dim("resolved by")} ${approval.resolved_by_label ?? "-"}${approval.self_approved ? fmt.yellow(" (self-approved)") : ""} ${fmt.dim(relativeTime(approval.resolved_at))}`);
  }
  if (approval.reason) console.log(`  ${fmt.dim("reason")} ${approval.reason}`);
  if (approval.execution) console.log(`  ${fmt.dim("ran")} ${approval.execution.ok ? fmt.green("ok") : fmt.red("failed")} ${approval.execution.detail}`);
  if (approval.status === "pending" && can_resolve === false && reason) console.log(`  ${fmt.dim(reason)}`);
  return approval;
}

async function waitForOutcome(c: Client, id: string): Promise<ApprovalRequest> {
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    const { approval } = await call<{ approval: ApprovalRequest }>(c, "GET", `/approvals/${encodeURIComponent(id)}`);
    if (approval.status !== "pending") return approval;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  fail("Still pending after 15 minutes; it stays open in the dashboard.");
}

async function resolve(c: Client, id: string, decision: "approve" | "deny", args: string[]): Promise<void> {
  const scope = option(args, "--scope");
  if (scope && !["once", "session", "rule"].includes(scope)) fail("--scope must be once, session, or rule.");
  const reason = option(args, "--reason");
  const signInRequired = c.remote !== null || await isAuthenticationRequired().catch(() => true);
  if (signInRequired) {
    // Device confirmation: the decision is made where the person is signed in.
    const link = `${c.base}/?approval=${encodeURIComponent(id)}`;
    console.log(`Confirm in the dashboard, signed in as yourself:\n\n  ${fmt.cyan(link)}\n`);
    console.log(fmt.dim(`Waiting for the request to be ${decision === "approve" ? "approved" : "denied"}… (Ctrl-C stops waiting; the request stays open)`));
    const outcome = await waitForOutcome(c, id);
    console.log(`${outcome.status === "approved" ? fmt.green("✓") : fmt.yellow("•")} ${outcome.id} ${outcome.status}${outcome.resolved_by_label ? ` by ${outcome.resolved_by_label}` : ""}.`);
    return;
  }
  const approval = await call<ApprovalRequest>(c, "POST", `/approvals/${encodeURIComponent(id)}/resolve`, {
    decision,
    ...(scope ? { grant_scope: scope } : {}),
    ...(reason ? { reason } : {}),
  });
  console.log(`${approval.status === "approved" ? fmt.green("✓") : fmt.yellow("•")} ${approval.id} ${approval.status}.`);
}

export async function runApprovals(args: string[]): Promise<void> {
  const [sub, id] = positionals(args, ["--all"]);
  if (!sub || sub === "help" || args.includes("--help")) {
    console.log(USAGE);
    return;
  }
  const c = await client(process.cwd(), args);
  switch (sub) {
    case "list":
      return list(c, args);
    case "show":
      if (!id) fail("Name the approval: konductor approvals show <id>");
      await show(c, id);
      return;
    case "approve":
    case "deny":
      if (!id) fail(`Name the approval: konductor approvals ${sub} <id>`);
      return resolve(c, id, sub, args);
    default:
      fail(`Unknown approvals command ${sub}.`, [USAGE]);
  }
}
