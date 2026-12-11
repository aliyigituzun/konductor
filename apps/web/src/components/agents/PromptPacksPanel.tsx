import type { PromptPack } from "../../lib/types.js";
import type { PromptPackDraft } from "./helpers.js";
import { FormGroup } from "./ConfigLayout.js";

interface PromptPacksPanelProps {
  promptPacks: PromptPack[];
  draft: PromptPackDraft;
  onDraftChange: (draft: PromptPackDraft) => void;
  onAdd: () => void;
  onDelete: (id: string) => void;
  busy: boolean;
}

/**
 * Prompt packs: the standing instructions prepended to every task an agent is given.
 *
 * They are what make a launched agent behave like a Konductor agent — reporting
 * progress through MCP — rather than a bare CLI session.
 */
export function PromptPacksPanel({
  promptPacks,
  draft,
  onDraftChange,
  onAdd,
  onDelete,
  busy,
}: PromptPacksPanelProps) {
  const update = (patch: Partial<PromptPackDraft>) => onDraftChange({ ...draft, ...patch });

  return (
    <div className="acfg">
      <section className="k-section">
        <div className="k-section__header">Prompt packs<span className="k-section__count">{promptPacks.length}</span></div>
        {promptPacks.length === 0 ? <p className="k-empty acfg__empty">No prompt packs yet.</p> : (
          <div className="acfg__scroll">
            <table className="k-table k-table--static acfg__table acfg__table--packs">
              <thead><tr><th>Name</th><th>Instructions</th><th>Files</th><th aria-label="Actions" /></tr></thead>
              <tbody>{promptPacks.map((pack) => (
                <tr key={pack.id}>
                  <td><span className="acfg__name">{pack.title}</span></td>
                  <td><span className="acfg__clamp" title={pack.instructions}>{pack.instructions}</span></td>
                  <td>{pack.file_refs.length > 0 ? pack.file_refs.map((ref) => <code key={ref} className="acfg__code acfg__code--line k-truncate" title={ref}>{ref}</code>) : <span className="k-faint">None</span>}</td>
                  <td>
                    <div className="acfg__actions">
                      <button
                        type="button"
                        className="k-btn k-btn--ghost k-btn--sm k-btn--danger"
                        disabled={busy || promptPacks.length === 1}
                        onClick={() => onDelete(pack.id)}
                        title={promptPacks.length === 1 ? "A project needs at least one prompt pack" : undefined}
                      >
                        Remove
                      </button>
                    </div>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      <section className="k-section">
        <div className="k-section__header">Add a prompt pack</div>
        <div className="k-section__body acfg__form">
          <FormGroup title="Prompt pack" layout="stack">
            <div className="k-field">
              <label className="k-label" htmlFor="pack-title">Name</label>
              <input id="pack-title" className="k-input" value={draft.title} onChange={(event) => update({ title: event.target.value })} />
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="pack-instructions">Instructions</label>
              <textarea id="pack-instructions" className="k-textarea" value={draft.instructions} onChange={(event) => update({ instructions: event.target.value })} />
            </div>
            <div className="k-field">
              <label className="k-label" htmlFor="pack-refs">File references</label>
              <input id="pack-refs" className="k-input" placeholder="CLAUDE.md, docs/ARCHITECTURE.md" value={draft.file_refs} onChange={(event) => update({ file_refs: event.target.value })} />
            </div>
          </FormGroup>
          <div className="k-actions acfg__submit">
            <button type="button" className="k-btn k-btn--primary" disabled={busy || !draft.title.trim() || !draft.instructions.trim()} onClick={onAdd}>Add prompt pack</button>
          </div>
        </div>
      </section>
    </div>
  );
}
