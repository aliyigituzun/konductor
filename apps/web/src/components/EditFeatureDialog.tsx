import React, { useState } from "react";
import type { FeatureCategory, FeatureItem, FeatureItemStatus, FeaturePhase } from "../lib/types.js";
import { ModalBackdrop } from "./ModalBackdrop.js";
import { ItemStatusOptions } from "./ItemStatusOptions.js";
import { XIcon } from "./icons.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { formatApiError } from "../lib/errors.js";

export interface EditFeatureDialogProps {
  item: FeatureItem;
  categoryId: string;
  categories: FeatureCategory[];
  phases: FeaturePhase[];
  onClose: () => void;
  onSave: (payload: { title: string; description?: string; status: FeatureItemStatus; category_id: string; phase_ids: string[] }) => Promise<void>;
  onDelete: () => Promise<void>;
}

export function EditFeatureDialog({ item, categoryId, categories, phases, onClose, onSave, onDelete }: EditFeatureDialogProps) {
  const [title, setTitle] = useState(item.title);
  const [description, setDescription] = useState(item.description ?? "");
  const [status, setStatus] = useState<FeatureItemStatus>(item.status);
  const [selectedCategoryId, setSelectedCategoryId] = useState(categoryId);
  const [phaseId, setPhaseId] = useState(item.phase_ids?.[0] ?? "");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDelete() {
    if (!window.confirm(`Delete feature "${item.title}"? This can't be undone.`)) return;
    setDeleting(true);
    setError(null);
    try {
      await onDelete();
    } catch (caught) {
      setError(formatApiError(caught));
      setDeleting(false);
    }
  }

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
        description: description.trim(),
        status,
        category_id: selectedCategoryId,
        phase_ids: phaseId ? [phaseId] : [],
      });
    } catch (caught) {
      setError(formatApiError(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalBackdrop locked={saving} onClose={onClose}>
      <form
        className="k-dialog ft__name-dialog"
        style={{ width: "min(520px, 100%)" }}
        role="dialog"
        aria-modal="true"
        aria-label="Edit feature"
        onSubmit={(event) => { void submit(event); }}
      >
        <div className="k-dialog__header">
          Edit feature
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" aria-label="Close" disabled={saving} onClick={onClose}><XIcon /></button>
        </div>
        <div className="k-dialog__body ft__dialog-body">
          <div className="k-field">
            <label className="k-label" htmlFor="ef-title">Title</label>
            <input id="ef-title" className="k-input" value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
          </div>
          <div className="k-field">
            <label className="k-label" htmlFor="ef-desc">Description</label>
            <textarea id="ef-desc" className="k-textarea" style={{ minHeight: 80 }} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Optional scope or acceptance criteria" />
          </div>
          <div className="k-field">
            <label className="k-label" htmlFor="ef-category">Feature category</label>
            <select id="ef-category" className="k-select" value={selectedCategoryId} onChange={(event) => setSelectedCategoryId(event.target.value)}>
              {categories.map((category) => <option key={category.id} value={category.id}>{category.title}</option>)}
            </select>
          </div>
          <div className="k-field">
            <label className="k-label" htmlFor="ef-phase">Phase</label>
            <select id="ef-phase" className="k-select" value={phaseId} disabled={phases.length === 0} onChange={(event) => setPhaseId(event.target.value)}>
              <option value="">{phases.length === 0 ? "No feature phases" : "No phase"}</option>
              {phases.map((phase) => <option key={phase.id} value={phase.id}>{phase.title}</option>)}
            </select>
          </div>
          <div className="k-field">
            <label className="k-label" htmlFor="ef-status">Status</label>
            <select id="ef-status" className="k-select" value={status} onChange={(event) => setStatus(event.target.value as FeatureItemStatus)}>
              <ItemStatusOptions />
            </select>
          </div>
          <ErrorNotice error={error} />
          <div className="k-actions">
            <button type="submit" className="k-btn k-btn--primary" disabled={saving || deleting || !title.trim()}>
              {saving ? "Saving…" : "Save changes"}
            </button>
            <button type="button" className="k-btn k-btn--ghost" disabled={saving || deleting} onClick={onClose}>Cancel</button>
            <span className="k-spacer" />
            <button type="button" className="k-btn k-btn--danger" disabled={saving || deleting} onClick={() => { void handleDelete(); }}>
              {deleting ? "Deleting…" : "Delete feature"}
            </button>
          </div>
        </div>
      </form>
    </ModalBackdrop>
  );
}
