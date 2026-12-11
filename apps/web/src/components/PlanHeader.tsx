import React from "react";
import type { PlanView } from "../lib/tabs.js";

interface PlanHeaderProps {
  view: PlanView;
  onView: (view: PlanView) => void;
  /** Page actions on the right: "New feature", "Start an agent". */
  actions?: React.ReactNode;
  /** Extra controls under the title, such as the to-do/asset-request switch. */
  children?: React.ReactNode;
}

/** Plan holds Features and To-dos under one heading with a two-option toggle. */
export function PlanHeader({ view, onView, actions, children }: PlanHeaderProps) {
  return (
    <div className="k-pagehead plan__head">
      <div className="k-pagehead__text">
        <h1 className="k-display-sm">Plan</h1>
        <div className="plan__switch">
          <div className="k-seg" role="group" aria-label="Plan view">
            <button type="button" className={`k-seg__btn${view === "features" ? " k-seg__btn--active" : ""}`} aria-pressed={view === "features"} onClick={() => onView("features")}>Features</button>
            <button type="button" className={`k-seg__btn${view === "todos" ? " k-seg__btn--active" : ""}`} aria-pressed={view === "todos"} onClick={() => onView("todos")}>To-dos</button>
          </div>
          {children}
        </div>
      </div>
      {actions ? <div className="k-pagehead__actions">{actions}</div> : null}
    </div>
  );
}
