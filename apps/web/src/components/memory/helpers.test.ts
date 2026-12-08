import { describe, expect, test } from "bun:test";
import { consolidationSummary, parseTags } from "./helpers.js";

describe("parseTags", () => {
  test("splits on commas and spaces, lower-cases, strips #, de-duplicates", () => {
    expect(parseTags(" Build, #ci  build,deploy ")).toEqual(["build", "ci", "deploy"]);
    expect(parseTags("")).toEqual([]);
  });
});

describe("consolidationSummary", () => {
  test("names the new digest version and the counts", () => {
    const digest = { id: "d", project_id: "p", version: 4, body: "", entry_ids: [], session_id: null, created_at: "2026-12-01T00:00:00.000Z" };
    expect(consolidationSummary({ digest, archived: 3, merged: 1 })).toBe("Digest v4 · 3 archived · 1 merged");
    expect(consolidationSummary({ digest: null, archived: 0, merged: 0 })).toBe("Digest unchanged · 0 archived · 0 merged");
  });
});
