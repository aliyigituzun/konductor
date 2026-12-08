import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentProfile, MemoryDigest, MemoryEntry, MemorySettings, PromptPack, RunOrchestration } from "@konductor/schema";
import { latestDigest, listDecisions, listMemory, readAssetLibrary, readDecision, readStatus } from "@konductor/store";

/**
 * The kickoff brief handed to a harness. Pure composition over store reads, kept
 * apart from the server so it can be tested without binding a port.
 */

export async function composePrompt(
  repoPath: string,
  prompt: string,
  packs: PromptPack[],
  featureItemIds: string[],
  todoIds: string[],
  decisionId: string | null | undefined,
  runId: string,
  projectId: string,
  profile: AgentProfile,
  agentTitle: string,
  source: "dashboard" | "cli",
  mcpEnabled: boolean,
  orchestration: RunOrchestration | null = null,
  /** The "Project memory" block (see `projectMemoryBlock`); null leaves it out. */
  memory: string | null = null,
): Promise<{ text: string; feature_item_title: string | null }> {
  const featureContexts = await Promise.all(featureItemIds.map((featureItemId) => resolveFeatureContext(repoPath, featureItemId, projectId)));
  const todoBlock = await resolveTodoContext(repoPath, projectId, todoIds);
  const decisionBlock = await resolveDecisionContext(repoPath, decisionId);
  const packBlocks = await Promise.all(
    packs.map(async (pack) => {
      const refs = await fileRefBlock(repoPath, pack);
      return [
        `## Prompt Pack: ${pack.title}`,
        pack.instructions,
        pack.mcp_reminder ?? null,
        refs || null,
      ]
        .filter(Boolean)
        .join("\n\n");
    }),
  );
  const featureBlocks = featureContexts.map((context) => context.feature_block).filter(Boolean);

  // To-dos are the work; features describe the scope that work belongs to. The
  // brief says so explicitly so an agent does not treat every listed feature as
  // something to build.
  const featureBlock = featureBlocks.length > 0
    ? [
      "## Feature Context",
      todoIds.length > 0
        ? "The features below are context for the selected to-dos, not a task list. Read them to understand scope, status, and related decisions; work on them only where a to-do or the operator prompt asks you to."
        : "The features below describe the scope of this run. Read them to understand status and related decisions; the work itself is defined by the operator prompt.",
      ...featureBlocks,
    ].join("\n\n")
    : null;

  // The orchestrator keeps every Konductor write to itself: subagents carry no
  // run identity, so their status writes would be unattributed or rejected.
  const orchestrationBlock = orchestration
    ? [
      "## Orchestration",
      `You are the orchestrator for this run. Delegate independent, self-contained pieces of the work to subagents of this same ${agentTitle} harness, with at most ${orchestration.max_subagents} running at once${orchestration.subagent_model ? `, using the model \`${orchestration.subagent_model}\` for each subagent` : ""}.`,
      "Give each subagent a complete brief: the files involved, the expected outcome, and how to verify it. Verify every subagent's result yourself before relying on it.",
      "Keep integration, final verification, and all Konductor MCP status and update writes in this session. Subagents must not write to Konductor.",
    ].join("\n\n")
    : null;

  const text = [
    `You are running inside a Konductor-managed ${agentTitle} session.`,
    todoBlock || null,
    featureBlock,
    decisionBlock || null,
    memory || null,
    ...packBlocks,
    orchestrationBlock,
    "## Required Workflow",
    "1. Inspect the relevant code and understand the task before editing files.",
    mcpEnabled
      ? "2. Konductor MCP is expected to be available here. Start by calling get_run_context, get_project_context, and get_current_status."
      : "2. Konductor MCP may not be available. If you cannot use it, say so clearly in your updates and final output.",
    "3. Use write_update after repository inspection, after meaningful implementation steps, and whenever you hit a blocker, permission issue, or scope change.",
    todoIds.length > 0
      ? "4. Work through the selected to-dos in order. When you finish one, call update_todo with status done to close it, record it with write_update (subject \"todo\", action \"success\") naming the to-do, and call write_status if its related features changed state."
      : featureItemIds.length > 0
        ? "4. If you complete or materially change any listed feature, call write_status before you finish so the dashboard reflects the outcome."
        : "4. If your work changes project state in a meaningful way, call write_status before you finish so the dashboard reflects the outcome.",
    "5. Do not report success unless the code changes actually landed and you either wrote status through MCP or explicitly explain why you could not.",
    mcpEnabled
      ? "6. Project memory: call memory_search before re-discovering how something in this project works, and record durable facts, conventions, decisions, and gotchas you learn with memory_write (short, specific entries; supersede outdated ones instead of duplicating them)."
      : null,
    "## Operator Prompt",
    prompt,
    "## Konductor Run Metadata",
    `run_id: ${runId}`,
    `profile_id: ${profile.id}`,
    `source: ${source}`,
    `mode: ${orchestration ? "orchestrator" : "single"}`,
    orchestration ? `max_subagents: ${orchestration.max_subagents}` : null,
    orchestration?.subagent_model ? `subagent_model: ${orchestration.subagent_model}` : null,
    todoIds.length > 0 ? `todo_ids: ${todoIds.join(", ")}` : null,
    featureItemIds.length > 0 ? `feature_item_ids: ${featureItemIds.join(", ")}` : null,
    decisionId ? `decision_id: ${decisionId}` : null,
    "If the Konductor MCP server is available, use it to read project context, write incremental updates, and persist status updates with this run context.",
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    text,
    feature_item_title: featureContexts[0]?.feature_item_title ?? null,
  };
}

/**
 * The to-do brief is the work itself: one section per selected to-do, each carrying
 * the features and managed assets it references.
 */
export async function resolveTodoContext(repoPath: string, projectId: string, todoIds: string[]): Promise<string> {
  if (todoIds.length === 0) return "";
  const [snap, library] = await Promise.all([readStatus(repoPath), readAssetLibrary(repoPath)]);
  const featureById = new Map(
    (snap?.features ?? []).flatMap((category) => category.items.map((item) => [item.id, { ...item, category: category.title }] as const)),
  );
  const sections = todoIds.map((todoId) => {
    const todo = snap?.todos?.find((item) => item.id === todoId);
    if (!todo) return `### Missing to-do\nTo-do \`${todoId}\` was selected, but it was not found in the latest status snapshot.`;
    const features = todo.related_feature_item_ids.map((id) => featureById.get(id)).filter(Boolean);
    const assets = todo.related_asset_ids.map((id) => library.assets.find((asset) => asset.id === id)).filter(Boolean);
    const featureLines = features.length
      ? ["Related features:", ...features.map((feature) => `- ${feature!.title} (${feature!.category}) — ${feature!.status}${feature!.description ? `: ${feature!.description}` : ""}`)]
      : [];
    const assetLines = assets.length
      ? ["Related managed assets:", ...assets.flatMap((asset) => {
        const base = `/api/project/${encodeURIComponent(projectId)}/assets/items/${encodeURIComponent(asset!.id)}`;
        const variations = asset!.variations.length
          ? asset!.variations.map((variation) => `  - ${variation.name}: ${base}/variations/${encodeURIComponent(variation.id)}/content (${variation.storage_path})`)
          : ["  - No variations uploaded yet."];
        return [`- ${asset!.name} [${asset!.id}]`, ...variations];
      })]
      : [];
    return [
      `### ${todo.title}`,
      `ID: ${todo.id}`,
      `Status: ${todo.status}`,
      todo.kind === "asset_request"
        ? "Kind: asset request — produce the asset, add it with add_asset_variation to the managed asset below, then close this to-do with update_todo."
        : null,
      todo.description ? `Description: ${todo.description}` : null,
      ...featureLines,
      ...assetLines,
    ].filter((line) => line !== null).join("\n");
  });
  return [
    todoIds.length === 1 ? "## Selected To-do" : "## Selected To-dos",
    todoIds.length === 1
      ? "This to-do is the work for this run. Its related features and managed-asset routes are the working context."
      : `These ${todoIds.length} to-dos are the work for this run. Their related features and managed-asset routes are the working context.`,
    ...sections,
  ].join("\n\n");
}

export async function fileRefBlock(repoPath: string, pack: PromptPack): Promise<string> {
  if (pack.file_refs.length === 0) return "";
  const parts: string[] = [];
  for (const fileRef of pack.file_refs) {
    const filePath = join(repoPath, fileRef);
    if (!existsSync(filePath)) continue;
    try {
      const content = await readFile(filePath, "utf-8");
      parts.push(`## File Reference: ${fileRef}\n${content}`);
    } catch {
      // Best effort only.
    }
  }
  return parts.join("\n\n");
}

export async function resolveFeatureContext(repoPath: string, featureItemId: string | null | undefined, projectId = ""): Promise<{
  feature_item_title: string | null;
  feature_block: string;
}> {
  if (!featureItemId) {
    return { feature_item_title: null, feature_block: "" };
  }

  const snap = await readStatus(repoPath);
  const feature =
    snap?.features
      ?.flatMap((category) =>
        category.items.map((item) => ({
          category_id: category.id,
          category_title: category.title,
          ...item,
        })),
      )
      .find((item) => item.id === featureItemId) ?? null;

  if (!feature) {
    return {
      feature_item_title: null,
      feature_block: `### Missing feature\nFeature item \`${featureItemId}\` was selected, but it was not found in the latest status snapshot.`,
    };
  }

  const related = (await listDecisions(repoPath)).filter((decision) => decision.feature_item_ids.includes(feature.id));
  const decisionLines = related.length === 0 ? [] : [
    "Related decisions:",
    ...related.map((decision) => {
      const chosen = decision.outcome
        ? decision.outcome.answer ?? decision.options.find((option) => option.id === decision.outcome?.option_id)?.title ?? decision.outcome.option_id
        : null;
      return decision.status === "resolved"
        ? `- [resolved] ${decision.title} → ${chosen}${decision.outcome?.rationale ? ` (${decision.outcome.rationale})` : ""}`
        : `- [open] ${decision.title}: ${decision.question}${decision.problem ? ` — ${decision.problem}` : ""} (do not decide this yourself; ask the operator)`;
    }),
  ];
  const library = feature.related_asset_ids?.length ? await readAssetLibrary(repoPath) : null;
  const assetLines = feature.related_asset_ids?.length && library
    ? [
      "Related managed assets:",
      ...feature.related_asset_ids.flatMap((assetId) => {
        const asset = library.assets.find((candidate) => candidate.id === assetId);
        if (!asset) return [];
        const base = `/api/project/${encodeURIComponent(projectId)}/assets/items/${encodeURIComponent(asset.id)}`;
        const variations = asset.variations.length
          ? asset.variations.map((variation) => `  - ${variation.name}: ${base}/variations/${encodeURIComponent(variation.id)}/content (${variation.storage_path})`)
          : ["  - No variations uploaded yet."];
        return [`- ${asset.name} [${asset.id}]`, ...variations];
      }),
    ]
    : [];

  return {
    feature_item_title: feature.title,
    feature_block: [
      `### ${feature.title}`,
      `ID: ${feature.id}`,
      `Category: ${feature.category_title}`,
      `Status: ${feature.status}`,
      feature.description ? `Description: ${feature.description}` : null,
      ...decisionLines,
      ...assetLines,
    ]
      .filter((line) => line !== null)
      .join("\n"),
  };
}

/** The chosen option of a resolved decision, so the agent carries it out rather than re-deciding. */
export async function resolveDecisionContext(repoPath: string, decisionId: string | null | undefined): Promise<string> {
  if (!decisionId) return "";
  const decision = await readDecision(repoPath, decisionId);
  if (!decision) {
    return `## Decision Hand-off\nDecision \`${decisionId}\` was selected, but it was not found in the project database.`;
  }
  const chosen = decision.outcome
    ? decision.options.find((option) => option.id === decision.outcome?.option_id) ?? null
    : null;
  const snap = await readStatus(repoPath);
  const featureTitles = new Map(
    (snap?.features ?? []).flatMap((category) => category.items.map((item) => [item.id, `${item.title} (${category.title})`] as const)),
  );
  const linked = decision.feature_item_ids.map((id) => featureTitles.get(id) ?? id);
  const created = (decision.outcome?.created_feature_item_ids ?? []).map((id) => featureTitles.get(id) ?? id);
  const rejected = decision.options.filter((option) => option.id !== chosen?.id).map((option) => option.title);
  return [
    "## Decision Hand-off",
    `ID: ${decision.id}`,
    `Title: ${decision.title}`,
    `Question: ${decision.question}`,
    decision.context ? `Context: ${decision.context}` : null,
    decision.problem ? `Problem: ${decision.problem}` : null,
    decision.kind === "open_ended"
      ? `Answer: ${decision.outcome?.answer ?? "(decision is still open)"}`
      : chosen
        ? `Chosen option: ${chosen.title}${chosen.description ? ` — ${chosen.description}` : ""}`
        : "Chosen option: (decision is still open)",
    chosen?.consequences ? `Consequences: ${chosen.consequences}` : null,
    decision.outcome?.rationale ? `Rationale: ${decision.outcome.rationale}` : null,
    rejected.length > 0 ? `Rejected options: ${rejected.join(", ")}` : null,
    linked.length > 0 ? `Linked features: ${linked.join("; ")}` : null,
    created.length > 0 ? `Features created by this decision: ${created.join("; ")}` : null,
    decision.kind === "open_ended"
      ? "Implement the answer. Do not reopen the decision; raise a new decision through Konductor MCP if it proves unworkable."
      : "Implement the chosen option. Do not reopen the decision or pick another option; raise a new decision through Konductor MCP if it proves unworkable.",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/**
 * The "Project memory" block every brief carries: the latest consolidated digest,
 * then pinned entries the digest does not already cover, capped at `maxChars`.
 * Pure, so it can be tested without a store.
 */
export function memoryBlock(digest: MemoryDigest | null, pinned: MemoryEntry[], maxChars: number): string {
  const covered = new Set(digest?.entry_ids ?? []);
  const pins = pinned.filter((entry) => entry.status === "active" && !covered.has(entry.id));
  if (!digest?.body.trim() && pins.length === 0) return "";
  const header = "## Project Memory\nWhat earlier agents and operators recorded about this project. Search for more with memory_search; record new durable facts with memory_write.";
  const parts: string[] = [];
  let budget = Math.max(0, maxChars - header.length - 2);
  const take = (text: string): boolean => {
    if (budget <= 0) return false;
    const clipped = text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text;
    parts.push(clipped);
    budget -= clipped.length + 2;
    return clipped === text;
  };
  if (pins.length > 0) {
    take(["### Pinned", ...pins.map((entry) => `- [${entry.kind}] ${entry.title}: ${entry.body.replace(/\s+/g, " ").trim()}`)].join("\n"));
  }
  if (digest?.body.trim()) take(`### Digest (v${digest.version})\n${digest.body.trim()}`);
  return parts.length > 0 ? [header, ...parts].join("\n\n") : "";
}

/** Read the digest and pinned entries for a project; empty when memory is off or unreadable. */
export async function projectMemoryBlock(projectId: string, settings: MemorySettings | undefined): Promise<string> {
  if (settings && !settings.enabled) return "";
  try {
    const [digest, pinned] = await Promise.all([
      latestDigest(projectId),
      listMemory(projectId, { status: "active", pinned: true }),
    ]);
    return memoryBlock(digest, pinned, settings?.digest_max_chars ?? 6000);
  } catch {
    return "";
  }
}
