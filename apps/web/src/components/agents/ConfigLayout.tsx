import type { ReactNode } from "react";

/**
 * The pieces every Agent configuration tab is built from: a list in a table whose
 * columns line up, and a form whose groups share one label column.
 *
 * The root class is `acfg`, never `cfg`: ConfigurationDialog.css gives `.cfg` a
 * fixed height and two grid rows, which stretched these panels apart.
 */
export function FormGroup({ title, note, layout = "fields", children }: { title: string; note?: string; layout?: "fields" | "checks" | "stack"; children: ReactNode }) {
  return (
    <div className="acfg__group" role="group" aria-label={title}>
      <div className="acfg__group-head">
        <h3 className="acfg__group-title">{title}</h3>
        {note ? <p className="k-note">{note}</p> : null}
      </div>
      <div className={`acfg__group-body acfg__group-body--${layout}`}>{children}</div>
    </div>
  );
}

/** Status in a fixed-width column: a dot and a word, the same everywhere. */
export function EnabledState({ on }: { on: boolean }) {
  return <span className={`acfg__state${on ? " acfg__state--on" : ""}`}><span className="k-dot" />{on ? "Enabled" : "Disabled"}</span>;
}
