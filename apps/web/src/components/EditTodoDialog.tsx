import React, { useState } from "react";
import type { AssetBucket, FeaturePhase, ManagedAsset, TodoItem } from "../lib/types.js";
import { ContextPickerField } from "./agents/ContextPickerField.js";
import { ModalBackdrop } from "./ModalBackdrop.js";
import { ItemStatusOptions } from "./ItemStatusOptions.js";
import { XIcon } from "./icons.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { formatApiError } from "../lib/errors.js";

const IMMINENT_PHASE_ID = "__konductor_imminent__";

export interface TodoFeatureOption {
  id: string;
  title: string;
  category: string;
  status: string;
}

export interface EditTodoDialogProps {
  todo: TodoItem;
  features: TodoFeatureOption[];
  phases: FeaturePhase[];
  assets: ManagedAsset[];
  buckets: AssetBucket[];
  onClose: () => void;
  onSave: (payload: {
    title: string;
    description?: string;
    status: TodoItem["status"];
    related_feature_item_ids: string[];
    related_phase_ids: string[];
    related_asset_ids: string[];
    imminent: boolean;
    requires_manual_check: boolean;
    check_notes?: string;
  }) => Promise<void>;
}

/** The editor owns all mutable to-do context; phase placement is direct, while
 * linked features continue to contribute their own phases in the queue. */
export function EditTodoDialog({ todo, features, phases, assets, buckets, onClose, onSave }: EditTodoDialogProps) {
  const [title, setTitle] = useState(todo.title);
  const [description, setDescription] = useState(todo.description ?? "");
  const [status, setStatus] = useState(todo.status);
  // Records created before the new context fields existed are still valid work
  // items. Start their editor with empty context instead of letting one missing
  // array take down the whole route.
  const [relatedFeatures, setRelatedFeatures] = useState(() => Array.isArray(todo.related_feature_item_ids) ? todo.related_feature_item_ids : []);
  const [relatedPhases, setRelatedPhases] = useState(() => Array.isArray(todo.related_phase_ids) ? todo.related_phase_ids : []);
  const [relatedAssets, setRelatedAssets] = useState(() => Array.isArray(todo.related_asset_ids) ? todo.related_asset_ids : []);
  const [imminent, setImminent] = useState(todo.imminent === true);
  const [requiresCheck, setRequiresCheck] = useState(todo.requires_manual_check === true);
  const [checkNotes, setCheckNotes] = useState(todo.check_notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim()) {
      setError("Title required.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave({
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        status,
        related_feature_item_ids: relatedFeatures,
        related_phase_ids: relatedPhases,
        related_asset_ids: relatedAssets,
        imminent,
        requires_manual_check: requiresCheck || status === "awaiting_check",
        check_notes: checkNotes.trim(),
      });
    } catch (caught) {
      setError(formatApiError(caught));
    } finally {
      setSaving(false);
    }
  }

  const phaseOptions = [
    { id: IMMINENT_PHASE_ID, title: "Imminent", detail: "Surfaces ahead of phase work" },
    ...phases.map((phase) => ({ id: phase.id, title: phase.title })),
  ];
  const selectedPhaseOptions = [...(imminent ? [IMMINENT_PHASE_ID] : []), ...relatedPhases];

  return (
    <ModalBackdrop locked={saving} onClose={onClose}>
      <form className="k-dialog td__edit-dialog" role="dialog" aria-modal="true" aria-label="Edit to-do" onSubmit={(event) => { void submit(event); }}>
        <div className="k-dialog__header">
          Edit to-do
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" aria-label="Close" disabled={saving} onClick={onClose}><XIcon /></button>
        </div>
        <div className="k-dialog__body td__edit-dialog-body">
          <div className="k-field">
            <label className="k-label" htmlFor="et-title">Title</label>
            <input id="et-title" className="k-input" value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
          </div>
          <div className="k-field">
            <label className="k-label" htmlFor="et-description">Description</label>
            <textarea id="et-description" className="k-textarea" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Optional context" />
          </div>
          <div className="k-field">
            <label className="k-label" htmlFor="et-status">Status</label>
            <select id="et-status" className="k-select" value={status} onChange={(event) => setStatus(event.target.value as TodoItem["status"])}>
              <ItemStatusOptions todo />
            </select>
          </div>
          <label className="td__check"><input type="checkbox" checked={requiresCheck} onChange={(event) => setRequiresCheck(event.target.checked)} /> Needs a manual check</label>
          {requiresCheck || status === "awaiting_check" ? (
            <div className="k-field">
              <label className="k-label" htmlFor="et-check-notes">What to check</label>
              <textarea id="et-check-notes" className="k-textarea" value={checkNotes} onChange={(event) => setCheckNotes(event.target.value)} placeholder="What a person should verify" />
            </div>
          ) : null}
          <ContextPickerField
            label="Related features"
            addLabel="Add feature"
            searchLabel="Search features"
            options={features.map((feature) => ({ id: feature.id, title: feature.title, detail: `${feature.category} · ${feature.status}` }))}
            selected={relatedFeatures}
            onChange={setRelatedFeatures}
          />
          <ContextPickerField
            label="Related phases"
            addLabel="Add phase"
            searchLabel="Search phases"
            options={phaseOptions}
            selected={selectedPhaseOptions}
            onChange={(selected) => {
              setImminent(selected.includes(IMMINENT_PHASE_ID));
              setRelatedPhases(selected.filter((id) => id !== IMMINENT_PHASE_ID));
            }}
          />
          <ContextPickerField
            label="Related assets"
            addLabel="Add asset"
            searchLabel="Search assets"
            options={assets.map((asset) => {
              const bucket = buckets.find((entry) => entry.id === asset.bucket_id);
              return { id: asset.id, title: asset.name, ...(bucket ? { detail: bucket.title } : {}) };
            })}
            selected={relatedAssets}
            onChange={setRelatedAssets}
          />
          <ErrorNotice error={error} />
          <div className="k-actions">
            <button type="submit" className="k-btn k-btn--primary" disabled={saving || !title.trim()}>{saving ? "Saving…" : "Save changes"}</button>
            <button type="button" className="k-btn k-btn--ghost" disabled={saving} onClick={onClose}>Cancel</button>
          </div>
        </div>
      </form>
    </ModalBackdrop>
  );
}
