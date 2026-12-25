import { useEffect, useMemo, useState } from "react";
import { offeredModels, type ConnectionModels, type ModelOption } from "@konductor/schema";
import "./Agents.css";
import { fetchConnectionModels, formatApiError, type AdapterProvider } from "../../lib/registry.js";
import type { ProviderConnection } from "../../lib/types.js";
import { connectionModels, contextWindowLabel, isListed, listSourceLabel, modelName } from "../../lib/models.js";
import { ModalBackdrop } from "../ModalBackdrop.js";
import { ChevronRightIcon, XIcon } from "../icons.js";

interface ModelFieldProps {
  id: string;
  label: string;
  projectId: string;
  value: string;
  onChange: (model: string) => void;
  provider: AdapterProvider | null;
  /** Asked for its own list when the picker opens. */
  connection: ProviderConnection | null;
  /** What a blank value runs, e.g. "Harness default". */
  blankLabel: string;
  disabled?: boolean;
}

/**
 * One model choice: the current model by name and id, and a searchable list of what
 * the provider offers. An id the list does not know can still be used, with a warning.
 */
export function ModelField({ id, label, projectId, value, onChange, provider, connection, blankLabel, disabled = false }: ModelFieldProps) {
  const [open, setOpen] = useState(false);
  const [live, setLive] = useState<ConnectionModels | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const connectionId = connection?.id ?? null;

  useEffect(() => { setLive(null); setLiveError(null); }, [connectionId, provider?.id]);

  useEffect(() => {
    if (!open || !connection || live) return;
    let cancelled = false;
    setLiveError(null);
    connectionModels(projectId, connection, fetchConnectionModels)
      .then((result) => { if (!cancelled) setLive(result); })
      .catch((error: unknown) => { if (!cancelled) setLiveError(formatApiError(error)); });
    return () => { cancelled = true; };
  }, [open, connectionId, projectId]);

  const listed = useMemo<AdapterProvider | null>(
    () => (provider && live ? { ...provider, models: offeredModels(provider, live.models), models_source: live.source } : provider),
    [provider, live],
  );
  const model = value.trim();
  const unlisted = isListed(listed, model) === false;
  const name = model ? modelName(listed?.models ?? [], model, provider?.id) : blankLabel;

  return (
    <div className="k-field">
      <span className="k-label" id={`${id}-label`}>{label}</span>
      <button type="button" id={id} className="k-input model__value" aria-labelledby={`${id}-label ${id}`} aria-haspopup="dialog" disabled={disabled} onClick={() => setOpen(true)}>
        <span className="k-truncate">{name}</span>
        {model && name !== model ? <code className="model__id k-truncate">{model}</code> : null}
        <ChevronRightIcon size={16} />
      </button>
      {unlisted ? <span className="k-note model__warning">Not in {provider!.title}’s model list</span> : null}
      {open ? (
        <ModelDialog
          label={label}
          provider={listed}
          value={model}
          blankLabel={blankLabel}
          source={listSourceLabel(listed?.models_source, connection)}
          liveError={liveError}
          onPick={(next) => { onChange(next); setOpen(false); }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

/** Models whose name or id contains every word typed. */
export function filterModels(models: readonly ModelOption[], query: string): ModelOption[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter((model) => {
    const text = `${model.title ?? ""} ${model.id}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function ModelDialog({ label, provider, value, blankLabel, source, liveError, onPick, onClose }: {
  label: string;
  provider: AdapterProvider | null;
  value: string;
  blankLabel: string;
  source: string;
  liveError: string | null;
  onPick: (model: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const models = provider?.models ?? [];
  const visible = filterModels(models, query);
  const typed = query.trim();
  const aliases = (provider?.model_aliases ?? []).filter((alias) => alias.includes(typed.toLowerCase()));
  const exact = models.some((model) => model.id === typed) || aliases.includes(typed);
  return (
    <ModalBackdrop onClose={onClose}>
      <div role="dialog" aria-modal="true" aria-label={label} className="k-dialog packs__dialog">
        <div className="k-dialog__header">
          <span>{provider ? `${provider.title} models` : label}</span>
          <span className="k-section__count">{models.length}</span>
          <span className="k-spacer" />
          <button type="button" aria-label="Close" className="k-dialog__close" onClick={onClose}><XIcon /></button>
        </div>
        <div className="packs__search">
          <input
            className="k-input"
            placeholder="Search, or type a model id"
            aria-label="Search, or type a model id"
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !typed) return;
              event.preventDefault();
              onPick(exact || visible.length !== 1 ? typed : visible[0]!.id);
            }}
          />
          {models.length > 0 ? <p className="k-note model__source">{source}</p> : null}
          {liveError ? <p className="k-note model__source model__warning">{liveError}</p> : null}
        </div>
        <div className="k-dialog__body packs__body">
          {!typed ? <ModelRow title={blankLabel} active={!value} onPick={() => onPick("")} /> : null}
          {aliases.map((alias) => <ModelRow key={alias} title={alias} detail="Always the latest" active={alias === value} onPick={() => onPick(alias)} />)}
          {visible.map((model) => (
            <ModelRow
              key={model.id}
              title={model.title ?? model.id}
              id={model.title ? model.id : undefined}
              detail={[contextWindowLabel(model.context_window), model.deprecated ? "retiring" : ""].filter(Boolean).join(" · ")}
              active={model.id === value}
              onPick={() => onPick(model.id)}
            />
          ))}
          {typed && !exact ? <ModelRow title={`Use “${typed}”`} detail={models.length > 0 ? "Not in the list" : ""} active={false} onPick={() => onPick(typed)} /> : null}
        </div>
      </div>
    </ModalBackdrop>
  );
}

function ModelRow({ title, id, detail, active, onPick }: { title: string; id?: string | undefined; detail?: string; active: boolean; onPick: () => void }) {
  return (
    <button type="button" className={`k-row model__row${active ? " k-row--active" : ""}`} aria-pressed={active} onClick={onPick}>
      <span className="model__name">{title}</span>
      {id ? <code className="model__id k-truncate">{id}</code> : null}
      {detail ? <span className="k-row__meta model__detail">{detail}</span> : null}
    </button>
  );
}
