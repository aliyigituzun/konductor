import { describe, expect, test } from "bun:test";
import { ApiErrorBodySchema } from "@konductor/schema";
import { ApiError, Router, errorResponse, json } from "./router.js";

const req = (method: string, path: string, body?: unknown) =>
  new Request(`http://localhost${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("Router", () => {
  test("matches a literal path", async () => {
    const router = new Router().get("/api/registry", () => json({ ok: true }));
    const res = await router.handle(req("GET", "/api/registry"));
    expect(res?.status).toBe(200);
    expect(await res!.json()).toEqual({ ok: true });
  });

  test("captures and decodes params", async () => {
    const router = new Router().get("/api/agent/:slug/read", ({ params }) => json(params));
    const res = await router.handle(req("GET", "/api/agent/login%20fix/read"));
    expect(await res!.json()).toEqual({ slug: "login fix" });
  });

  test("returns null when nothing matches, so callers can fall through", async () => {
    const router = new Router().get("/api/registry", () => json({}));
    expect(await router.handle(req("GET", "/index.html"))).toBeNull();
  });

  test("distinguishes methods on the same path", async () => {
    const router = new Router()
      .get("/api/project/:id", () => json({ verb: "get" }))
      .delete("/api/project/:id", () => json({ verb: "delete" }));
    expect(await (await router.handle(req("DELETE", "/api/project/x")))!.json()).toEqual({
      verb: "delete",
    });
  });

  test("a shorter pattern never swallows a longer path", async () => {
    // /api/project/:id must not answer /api/project/x/agents.
    const router = new Router()
      .get("/api/project/:id/agents", () => json({ route: "agents" }))
      .get("/api/project/:id", () => json({ route: "detail" }));
    expect(await (await router.handle(req("GET", "/api/project/x/agents")))!.json()).toEqual({
      route: "agents",
    });
    expect(await (await router.handle(req("GET", "/api/project/x")))!.json()).toEqual({
      route: "detail",
    });
  });

  test("registration order does not decide which of the two wins", async () => {
    const router = new Router()
      .get("/api/project/:id", () => json({ route: "detail" }))
      .get("/api/project/:id/agents", () => json({ route: "agents" }));
    expect(await (await router.handle(req("GET", "/api/project/x/agents")))!.json()).toEqual({
      route: "agents",
    });
  });

  test("query strings are not part of matching", async () => {
    const router = new Router().get("/api/project/:id/doc", ({ url }) =>
      json({ file: url.searchParams.get("file") }),
    );
    const res = await router.handle(req("GET", "/api/project/x/doc?file=README.md"));
    expect(await res!.json()).toEqual({ file: "README.md" });
  });

  test("a thrown ApiError becomes its declared status and code", async () => {
    const router = new Router().get("/api/boom", () => {
      throw new ApiError("Nope.", { status: 404, code: "PROJECT_UNREACHABLE", hint: "Try again." });
    });
    const res = await router.handle(req("GET", "/api/boom"));
    expect(res?.status).toBe(404);
    expect(await res!.json()).toEqual({
      error: "Nope.",
      code: "PROJECT_UNREACHABLE",
      category: "not_found",
      hint: "Try again.",
      details: [],
    });
  });

  test("an unexpected throw becomes a 500 with a reference and no internals", async () => {
    const router = new Router().get("/api/boom", () => {
      throw new TypeError("undefined is not a function at /secret/path.ts");
    });
    const originalError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      const res = await router.handle(req("GET", "/api/boom"));
      expect(res?.status).toBe(500);
      const body = (await res!.json()) as { code: string; category: string; error: string; reference: string };
      expect(body.code).toBe("INTERNAL_ERROR");
      expect(body.category).toBe("internal");
      expect(body.error).not.toContain("secret");
      expect(body.reference).toMatch(/^err_/);
      expect(String(logged[0]?.[0])).toContain(body.reference);
    } finally {
      console.error = originalError;
    }
  });
});

describe("errorResponse", () => {
  test("gives every failure the shared envelope", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      for (const error of [new ApiError("a"), new Error("b")]) {
        const body = await errorResponse(error).json();
        expect(ApiErrorBodySchema.safeParse(body).success).toBe(true);
      }
    } finally {
      console.error = originalError;
    }
  });

  test("a code's category sets the default status", () => {
    expect(new ApiError("x", { code: "PROJECT_NOT_FOUND" }).status).toBe(404);
    expect(new ApiError("x", { code: "BRANCH_LEASED" }).status).toBe(409);
    expect(new ApiError("x", { code: "PROJECT_NOT_FOUND", status: 400 }).status).toBe(400);
  });

  test("errors relayed from a peer keep their code, known or not", () => {
    expect(ApiError.fromPeer({ error: "Gone.", code: "RUN_NOT_FOUND" }, 404, "fallback").code).toBe("RUN_NOT_FOUND");
    const future = ApiError.fromPeer({ code: "SOMETHING_NEW" }, 418, "Fallback.");
    expect(future.code as string).toBe("SOMETHING_NEW");
    expect(future.message).toBe("Fallback.");
  });
});
