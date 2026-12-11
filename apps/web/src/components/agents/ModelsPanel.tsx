import { useState } from "react";
import type { AdapterInfo } from "../../lib/registry.js";
import { contextWindowLabel, listSourceLabel } from "../../lib/models.js";
import { filterModels } from "./ModelField.js";

/** Reference list: which models each provider offers, per harness. */
export function ModelsPanel({ adapters, loading }: { adapters: AdapterInfo[]; loading: boolean }) {
  const [adapterId, setAdapterId] = useState("");
  const [query, setQuery] = useState("");
  const adapter = adapters.find((item) => item.id === adapterId) ?? adapters.find((item) => item.installed) ?? adapters[0] ?? null;
  if (!adapter) return <p className="k-empty">{loading ? "Loading…" : "No agent harnesses are available."}</p>;

  const searching = query.trim() !== "";
  const groups = adapter.providers
    .map((provider) => ({ provider, models: filterModels(provider.models, query) }))
    .filter((group) => !searching || group.models.length > 0)
    .sort((a, b) => Number(b.provider.models.length > 0) - Number(a.provider.models.length > 0));
  return (
    <div className="acfg">
      <div className="acfg__filters">
        <div className="k-field">
          <label className="k-label" htmlFor="models-adapter">Harness</label>
          <select id="models-adapter" className="k-select" value={adapter.id} onChange={(event) => setAdapterId(event.target.value)}>
            {adapters.map((item) => <option key={item.id} value={item.id}>{item.title}{item.installed ? "" : " (not installed)"}</option>)}
          </select>
        </div>
        <div className="k-field">
          <label className="k-label" htmlFor="models-search">Search</label>
          <input id="models-search" className="k-input" placeholder="Model name or id" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
      </div>
      <section className="k-section">
        {groups.length === 0 ? <p className="k-empty model__empty">No matches.</p> : groups.map(({ provider, models }) => (
          <details key={`${adapter.id}:${provider.id}:${searching}`} className="model__group" open={searching || adapter.providers.length === 1}>
            <summary>
              <strong>{provider.title}</strong>
              <span className="k-section__count">{models.length || ""}</span>
              <span className="k-row__meta">{provider.models.length > 0 ? listSourceLabel(provider.models_source) : "Takes any model id"}</span>
            </summary>
            {models.map((model) => (
              <div key={model.id} className="k-row model__row">
                <span className="model__name">{model.title ?? model.id}</span>
                {model.title ? <code className="model__id k-truncate">{model.id}</code> : null}
                <span className="k-row__meta model__detail">{[contextWindowLabel(model.context_window), model.deprecated ? "retiring" : ""].filter(Boolean).join(" · ")}</span>
              </div>
            ))}
          </details>
        ))}
      </section>
    </div>
  );
}
