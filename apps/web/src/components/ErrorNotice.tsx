import React from "react";
import { Link } from "react-router-dom";
import { describeError, type DescribedError } from "../lib/errors.js";
import "./ErrorNotice.css";

/**
 * Error presentation for the whole dashboard. Three sizes, one vocabulary:
 * - ErrorNotice: inline, inside a form, dialog, or section (a failed save, load, or launch).
 * - ErrorState: replaces a page or a panel that could not load at all.
 * - AppErrorBoundary: catches a render crash so the page never goes blank.
 * Copy comes from describeError/formatApiError (lib/errors.ts); see DESIGN.md "Errors".
 */

interface NoticeContent {
  title: string;
  lines: string[];
  reference: string | null;
}

/** Errors arrive as ApiErrors or as text already passed through formatApiError. */
function noticeContent(error: unknown): NoticeContent | null {
  if (error === null || error === undefined || error === false || error === "") return null;
  if (typeof error === "string") {
    const [title = "", ...rest] = error.split("\n").map((line) => line.trim()).filter(Boolean);
    const referenceLine = rest.find((line) => /^Reference err_/.test(line));
    return {
      title,
      lines: rest.filter((line) => line !== referenceLine),
      reference: referenceLine ? referenceLine.replace(/^Reference /, "") : null,
    };
  }
  const described: DescribedError = describeError(error);
  return {
    title: described.title,
    lines: [described.hint, ...described.details].filter((line): line is string => Boolean(line)),
    reference: described.reference,
  };
}

function ErrorMark() {
  // Blocked = brick square, the same shape StatusGlyph uses, so colour is never alone.
  return (
    <svg className="k-alert__mark" width="12" height="12" viewBox="0 0 14 14" aria-hidden="true">
      <rect x="2" y="2" width="10" height="10" rx="1.5" fill="currentColor" />
    </svg>
  );
}

export function ErrorNotice({
  error,
  onRetry,
  onDismiss,
  className,
}: {
  error: unknown;
  onRetry?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const content = noticeContent(error);
  if (!content) return null;
  return (
    <div className={`k-alert k-alert--danger${className ? ` ${className}` : ""}`} role="alert">
      <ErrorMark />
      <div className="k-alert__body">
        <div className="k-alert__title">{content.title}</div>
        {content.lines.map((line, index) => <div key={index} className="k-alert__line">{line}</div>)}
        {content.reference ? <div className="k-alert__ref">Reference <code>{content.reference}</code></div> : null}
      </div>
      {onRetry || onDismiss ? (
        <div className="k-alert__actions">
          {onRetry ? <button type="button" className="k-btn k-btn--sm" onClick={onRetry}>Try again</button> : null}
          {onDismiss ? <button type="button" className="k-btn k-btn--sm k-btn--ghost" onClick={onDismiss}>Dismiss</button> : null}
        </div>
      ) : null}
    </div>
  );
}

export function ErrorState({
  error,
  title,
  detail,
  onRetry,
  homeLink = true,
  actions,
}: {
  /** A thrown value; its reading supplies title and detail unless they are given. */
  error?: unknown;
  title?: string;
  detail?: string | null;
  onRetry?: (() => void) | undefined;
  homeLink?: boolean;
  /** Extra links or buttons, after Try again. */
  actions?: React.ReactNode;
}) {
  const content = error !== undefined ? noticeContent(error) : null;
  const heading = title ?? content?.title ?? "Something went wrong.";
  const lines = detail !== undefined ? (detail ? [detail] : []) : content?.lines ?? [];
  return (
    <div className="k-error-state" role="alert">
      <ErrorMark />
      <h1 className="k-error-state__title">{heading}</h1>
      {lines.map((line, index) => <p key={index} className="k-error-state__line">{line}</p>)}
      {content?.reference ? <p className="k-error-state__ref">Reference <code>{content.reference}</code></p> : null}
      {onRetry || homeLink || actions ? (
        <div className="k-error-state__actions">
          {onRetry ? <button type="button" className="k-btn k-btn--primary" onClick={onRetry}>Try again</button> : null}
          {actions}
          {homeLink ? <Link className="k-btn" to="/">All projects</Link> : null}
        </div>
      ) : null}
    </div>
  );
}

export function NotFoundState({ what = "page" }: { what?: string }) {
  return <ErrorState title={`This ${what} doesn't exist`} detail="It may have been moved or removed." />;
}

interface BoundaryProps {
  /** Changing it (the route) clears a caught crash. */
  resetKey: string;
  children: React.ReactNode;
}

export class AppErrorBoundary extends React.Component<BoundaryProps, { crashed: boolean }> {
  override state = { crashed: false };

  static getDerivedStateFromError(): { crashed: boolean } {
    return { crashed: true };
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error("Dashboard render error", error, info.componentStack);
  }

  override componentDidUpdate(previous: BoundaryProps): void {
    if (this.state.crashed && previous.resetKey !== this.props.resetKey) this.setState({ crashed: false });
  }

  override render(): React.ReactNode {
    if (!this.state.crashed) return this.props.children;
    return (
      <ErrorState
        title="This page stopped working"
        detail="Reload to try again. Your work on the server is not affected."
        onRetry={() => window.location.reload()}
      />
    );
  }
}
