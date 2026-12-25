/**
 * Comparing and naming model ids.
 *
 * The same model is spelled several ways: a bare id (`claude-sonnet-5-5`), the
 * `provider/id` form multi-provider harnesses use, a dated snapshot, a short alias
 * the harness resolves (`sonnet`), or an id with a variant suffix (`[1m]`).
 */

/** `anthropic/claude-sonnet-5-5[1m]` → `claude-sonnet-5-5`, given its provider. */
export function bareModelId(model: string, provider?: string | null): string {
  const trimmed = model.trim().replace(/\[[^\]]*\]$/, "");
  return provider && trimmed.startsWith(`${provider}/`) ? trimmed.slice(provider.length + 1) : trimmed;
}

/**
 * Whether the model a harness reports is the one that was asked for. Dated
 * snapshots match their undated id, and a version-less alias matches any version
 * of its family; `claude-opus-5` does not match `claude-opus-5-5`.
 */
export function isSameModel(requested: string, reported: string, provider?: string | null): boolean {
  const wanted = bareModelId(requested, provider).toLowerCase();
  const running = bareModelId(reported, provider).toLowerCase();
  if (wanted === running) return true;
  const undated = (id: string) => id.replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "");
  if (undated(wanted) === undated(running)) return true;
  // An alias such as `opus` carries no version and no vendor prefix.
  return /^[a-z]+$/.test(wanted) && running.split(/[-_./]/).includes(wanted);
}

/** The listed model an id refers to, or null when the list does not know it. */
export function findModel<T extends { id: string }>(models: readonly T[], id: string, provider?: string | null): T | null {
  const wanted = bareModelId(id, provider);
  return models.find((model) => model.id === id.trim()) ?? models.find((model) => model.id === wanted) ?? null;
}

/** The models of a provider's list that this harness can actually run. */
export function offeredModels<T extends { id: string; deprecated?: boolean | undefined }>(
  provider: { models_match?: string | undefined; hide_deprecated?: boolean | undefined },
  models: readonly T[],
): T[] {
  const pattern = provider.models_match ? new RegExp(provider.models_match) : null;
  return models.filter((model) => (!pattern || pattern.test(model.id)) && !(provider.hide_deprecated && model.deprecated));
}
