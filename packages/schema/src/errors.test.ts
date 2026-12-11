import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { fileURLToPath } from "node:url";
import { ERROR_CODES, errorCategoryOf, errorStatusOf, newErrorReference } from "./errors.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

describe("error catalog", () => {
  test("every code literal in the source is catalogued", async () => {
    const missing = new Set<string>();
    for (const pattern of ["packages/*/src/**/*.ts", "apps/*/src/**/*.{ts,tsx}", "apps/web/vite.config.ts"]) {
      for await (const file of new Glob(pattern).scan(repoRoot)) {
        if (file.includes(".test.") || file.includes("node_modules")) continue;
        const text = await Bun.file(`${repoRoot}${file}`).text();
        for (const match of text.matchAll(/\bcode:\s*"([A-Z][A-Z0-9_]+)"/g)) {
          if (!(match[1]! in ERROR_CODES)) missing.add(`${match[1]} (${file})`);
        }
      }
    }
    expect([...missing]).toEqual([]);
  });

  test("categories drive default statuses", () => {
    expect(errorStatusOf("PROJECT_NOT_FOUND")).toBe(404);
    expect(errorStatusOf("APPROVAL_REQUIRED")).toBe(202);
    expect(errorStatusOf("HOST_UNREACHABLE")).toBe(503);
  });

  test("unknown codes fall back on the status", () => {
    expect(errorCategoryOf("SESSION_REQUIRED", 401)).toBe("unauthenticated");
    expect(errorCategoryOf("SOME_FUTURE_CODE", 404)).toBe("not_found");
    expect(errorCategoryOf(null, 503)).toBe("unavailable");
    expect(errorCategoryOf(null, 500)).toBe("internal");
    expect(errorCategoryOf(null, 422)).toBe("invalid");
  });

  test("references are short and log-searchable", () => {
    expect(newErrorReference()).toMatch(/^err_[a-z2-9]{8}$/);
  });
});

describe("toErrorEnvelope", () => {
  test("fills in code and category on hand-built error bodies", async () => {
    const { toErrorEnvelope } = await import("./errors.js");
    expect(toErrorEnvelope({ error: "Not found" }, 404)).toEqual({ error: "Not found", code: "NOT_FOUND", category: "not_found" });
    expect(toErrorEnvelope({ error: "x", code: "expired" }, 401)).toEqual({ error: "x", code: "expired", category: "unauthenticated" });
    expect(toErrorEnvelope({ ok: true }, 200)).toEqual({ ok: true });
  });
});
