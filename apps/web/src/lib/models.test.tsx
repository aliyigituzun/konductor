import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelDialog, filterModels } from "../components/agents/ModelField.js";
import { contextWindowLabel, describeModel, isListed, sessionModel } from "./models.js";
import type { AdapterInfo, AdapterProvider } from "./registry.js";

const anthropic: AdapterProvider = {
  id: "anthropic", title: "Anthropic",
  models: [{ id: "claude-sonnet-5-5", title: "Claude Sonnet 5.5", context_window: 1_000_000 }, { id: "claude-old", title: "Claude Old", deprecated: true }],
  model_aliases: ["sonnet"],
  models_source: { kind: "manifest", fetched_at: null },
};
const adapter = { id: "claude_code", providers: [anthropic] } as unknown as AdapterInfo;

describe("model labels", () => {
  test("a profile always names its provider and model", () => {
    expect(describeModel({ provider: "anthropic", model: "claude-sonnet-5-5" }, adapter)).toBe("Anthropic · Claude Sonnet 5.5");
    expect(describeModel({ model: "claude-next" }, adapter)).toBe("Anthropic · claude-next");
    expect(describeModel({}, adapter)).toBe("Anthropic · harness default");
  });

  test("only a known list can call a model unlisted", () => {
    expect(isListed(anthropic, "claude-sonnet-5-5[1m]")).toBe(true);
    expect(isListed(anthropic, "sonnet")).toBe(true);
    expect(isListed({ ...anthropic, model_aliases: [] }, "sonnet")).toBe(false);
    expect(isListed({ id: "ollama", models: [] }, "qwen:7b")).toBeNull();
    expect(isListed(anthropic, "")).toBeNull();
  });

  test("a session shows what runs, and says when that is not what was asked for", () => {
    expect(sessionModel({ provider: "anthropic", model: null })).toEqual({ label: "Anthropic · harness default", model: "", mismatch: null });
    expect(sessionModel({ provider: "anthropic", model: "sonnet", reported_model: "claude-sonnet-5-5" }))
      .toEqual({ label: "Anthropic · claude-sonnet-5-5", model: "claude-sonnet-5-5", mismatch: null });
    expect(sessionModel({ provider: "anthropic", model: "sonnet", reported_model: "opencode/big-pickle" }))
      .toEqual({ label: "opencode/big-pickle", model: "opencode/big-pickle", mismatch: "Running opencode/big-pickle, not sonnet" });
  });

  test("context sizes read as words", () => {
    expect([contextWindowLabel(1_048_576), contextWindowLabel(200_000), contextWindowLabel(undefined)]).toEqual(["1M context", "200k context", ""]);
  });
});

test("the picker lists names, ids and the source, and search matches either", () => {
  const html = renderToStaticMarkup(
    <ModelDialog label="Model" provider={anthropic} value="" blankLabel="Harness default" source="models.dev, 2h ago" liveError={null} onPick={() => {}} onClose={() => {}} />,
  );
  for (const text of ["Anthropic models", "Harness default", "sonnet", "Claude Sonnet 5.5", "claude-sonnet-5-5", "1M context", "retiring", "models.dev, 2h ago"]) expect(html).toContain(text);
  expect(filterModels(anthropic.models, "5.5 sonnet").map((model) => model.id)).toEqual(["claude-sonnet-5-5"]);
});
