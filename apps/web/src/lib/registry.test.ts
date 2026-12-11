import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, fetchHostHealth, fetchProject, formatApiError, projectFileUrl } from "./registry.js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function stubFetch(status: number, body: string) {
  globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
}

describe("formatApiError", () => {
  test("lays out headline, next step, details, and reference; never codes or labels", () => {
    const error = new ApiError("Launch failed.", {
      status: 500,
      code: "AGENT_LAUNCH_FAILED",
      hint: "Check the host log.",
      runId: "run-1",
      details: ["tmux exited 1"],
      reference: "err_abc23456",
    });
    expect(formatApiError(error)).toBe("Launch failed.\nCheck the host log.\ntmux exited 1\nReference err_abc23456");
  });

  test("omits the optional parts that are missing", () => {
    expect(formatApiError(new ApiError("Nope.", { status: 404 }))).toBe("Nope.");
  });

  test("keeps developer messages out of plain errors", () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      expect(formatApiError(new Error("undefined is not a function"))).toBe("Something went wrong.\nTry again, or reload the page.");
    } finally {
      console.error = originalError;
    }
    expect(formatApiError("string failure")).toBe("string failure");
  });

  test("turns a failed connection into words", () => {
    expect(formatApiError(new TypeError("Failed to fetch")).split("\n")[0]).toBe("Can't reach Konductor.");
  });
});

describe("request handling", () => {
  test("turns the API's error envelope into an ApiError", async () => {
    stubFetch(410, JSON.stringify({ error: "Gone.", code: "PROJECT_UNREACHABLE", hint: "Re-init.", details: ["a", 1] }));
    const attempt = fetchProject("demo");
    await expect(attempt).rejects.toBeInstanceOf(ApiError);
    await expect(attempt).rejects.toMatchObject({
      message: "Gone.",
      status: 410,
      code: "PROJECT_UNREACHABLE",
      hint: "Re-init.",
      details: ["a", "1"],
      runId: null,
    });
  });

  test("falls back to a readable message when the failure body is not JSON", async () => {
    stubFetch(502, "<html>Bad Gateway</html>");
    await expect(fetchHostHealth()).rejects.toMatchObject({ status: 502, code: null, message: "Konductor is not responding." });
  });

  test("an OK response without a JSON body is still an error", async () => {
    stubFetch(200, "");
    await expect(fetchHostHealth()).rejects.toBeInstanceOf(ApiError);
  });

  test("parses a successful JSON body", async () => {
    stubFetch(200, JSON.stringify({ ok: true, running: true }));
    expect(await fetchHostHealth()).toMatchObject({ ok: true, running: true });
  });
});

describe("projectFileUrl", () => {
  test("encodes the path as a query parameter (ids are already slugs)", () => {
    expect(projectFileUrl("demo", "docs/a b.md")).toBe("/api/project/demo/file?path=docs%2Fa%20b.md");
  });
});

describe("connection failures", () => {
  test("a request that never reaches Konductor becomes a CONNECTION_FAILED ApiError", async () => {
    globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    await expect(fetchHostHealth()).rejects.toMatchObject({ status: 0, code: "CONNECTION_FAILED", message: "Can't reach Konductor." });
  });

  test("an error's category comes from the shared catalog", () => {
    expect(new ApiError("x", { status: 404, code: "PROJECT_NOT_FOUND" }).category).toBe("not_found");
    expect(new ApiError("x", { status: 503 }).category).toBe("unavailable");
  });
});
