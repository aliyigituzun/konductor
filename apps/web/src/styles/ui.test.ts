import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(import.meta.dir, "ui.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Declarations of the blocks whose selector is exactly `selector`. */
function rule(selector: string): string {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => m[1]?.trim() === selector)
    .map((m) => m[2] ?? "")
    .join(";");
}

describe("form controls", () => {
  test("selects drop native chrome so their text lines up with inputs", () => {
    const select = rule(".k-select");
    expect(select).toMatch(/(^|;|\s)appearance:\s*none/);
    expect(select).not.toMatch(/appearance:\s*auto/);
    expect(select).toContain("background-image");
  });

  test("inputs and selects share the same left padding", () => {
    const shared = css.match(/\.k-input,\s*\.k-select,\s*\.k-textarea\s*\{([^}]*)\}/);
    expect(shared?.[1]).toMatch(/padding:\s*8px 12px/);
    const select = rule(".k-select");
    expect(select).not.toMatch(/padding-left|padding:/);
    expect(select).toMatch(/padding-right:\s*32px/);
  });
});
