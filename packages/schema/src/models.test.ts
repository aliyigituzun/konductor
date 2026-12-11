import { describe, expect, test } from "bun:test";
import { bareModelId, findModel, isSameModel } from "./models.js";

describe("model ids", () => {
  test("bareModelId drops the provider prefix and a variant suffix only", () => {
    expect(bareModelId("anthropic/claude-sonnet-5-5[1m]", "anthropic")).toBe("claude-sonnet-5-5");
    expect(bareModelId("meta/llama-5", "openrouter")).toBe("meta/llama-5");
  });

  test("a reported model matches its request across spellings, not across versions", () => {
    expect(isSameModel("claude-sonnet-5-5", "anthropic/claude-sonnet-5-5", "anthropic")).toBe(true);
    expect(isSameModel("claude-haiku-4-5", "claude-haiku-4-5-20251001", "anthropic")).toBe(true);
    expect(isSameModel("sonnet", "claude-sonnet-5-5", "anthropic")).toBe(true);
    expect(isSameModel("claude-opus-5", "claude-opus-5-5", "anthropic")).toBe(false);
    expect(isSameModel("sonnet", "opencode/big-pickle", "anthropic")).toBe(false);
  });

  test("findModel accepts the prefixed form and full ids that contain a slash", () => {
    const models = [{ id: "claude-sonnet-5-5" }, { id: "openrouter/auto" }];
    expect(findModel(models, "anthropic/claude-sonnet-5-5", "anthropic")?.id).toBe("claude-sonnet-5-5");
    expect(findModel(models, "openrouter/auto", "openrouter")?.id).toBe("openrouter/auto");
    expect(findModel(models, "sonnet", "anthropic")).toBeNull();
  });
});
