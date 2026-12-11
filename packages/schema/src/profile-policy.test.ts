import { describe, expect, test } from "bun:test";
import { AgentAdapterManifestSchema, type AgentAdapterManifest } from "./agent.js";
import { AgentProfileSchema, type AgentProfile, type ProviderConnection } from "./config.js";
import {
  expectedTransport,
  formatArgv,
  harnessCapabilities,
  parseArgv,
  resolveRunPolicy,
  validateProfile,
} from "./profile-policy.js";

const claude: AgentAdapterManifest = AgentAdapterManifestSchema.parse({
  id: "claude_code",
  title: "Claude Code",
  binary: "claude",
  launch: { args: ["--model", "{{model}}"] },
  providers: [{ id: "anthropic", title: "Anthropic", models: [] }],
  transports: [{ kind: "claude_agent_sdk" }],
  mcp: { kind: "mcp_json" },
});
const pi: AgentAdapterManifest = AgentAdapterManifestSchema.parse({
  id: "pi",
  title: "Pi",
  binary: "pi",
  providers: [{ id: "anthropic", title: "Anthropic" }, { id: "ollama", title: "Ollama" }],
  mcp: { kind: "none" },
});

const profile = (patch: Partial<AgentProfile> = {}): AgentProfile =>
  AgentProfileSchema.parse({ id: "p", title: "P", adapter: "claude_code", ...patch });

const connection = (patch: Partial<ProviderConnection> = {}): ProviderConnection => ({
  id: "local",
  title: "Local Ollama",
  kind: "local_endpoint",
  endpoint: "http://127.0.0.1:11434",
  provider: "ollama",
  compatible_adapters: ["pi"],
  models: [],
  enabled: true,
  ...patch,
});

describe("parseArgv / formatArgv", () => {
  test("keeps quoted arguments together", () => {
    expect(parseArgv(`--name "two words" --flag='a b' plain`)).toEqual(["--name", "two words", "--flag=a b", "plain"]);
    expect(parseArgv(`say \\"hi\\" "a \\"b\\""`)).toEqual(["say", `"hi"`, `a "b"`]);
    expect(parseArgv("  ")).toEqual([]);
    expect(parseArgv(`--empty ""`)).toEqual(["--empty", ""]);
  });

  test("rejects an unterminated quote", () => {
    expect(() => parseArgv(`--name "open`)).toThrow(/Unterminated double quote/);
  });

  test("round-trips through formatArgv", () => {
    const argv = ["--name", "two words", "it's", "", "--x=1"];
    expect(parseArgv(formatArgv(argv))).toEqual(argv);
  });
});

describe("capabilities and enforcement", () => {
  test("Claude SDK holds budget and turns natively and caps subagents", () => {
    const caps = harnessCapabilities(claude, "claude_agent_sdk");
    const policy = resolveRunPolicy(caps, { max_budget_usd: 5, max_turns: 20, max_subagents: 3 });
    expect(policy).toMatchObject({
      budget_enforcement: "native",
      turn_enforcement: "native",
      subagent_enforcement: "konductor",
      token_accuracy: "reported",
      cost_accuracy: "estimated",
      subagent_usage: "included",
    });
  });

  test("tmux promises nothing it cannot hold", () => {
    const caps = harnessCapabilities(pi, "tmux");
    const policy = resolveRunPolicy(caps, { max_budget_usd: 5, max_turns: 20, max_subagents: 3 });
    expect(policy).toMatchObject({ budget_enforcement: "none", turn_enforcement: "none", subagent_enforcement: "advisory", token_accuracy: "unknown" });
    expect(caps.mcp).toBe("unsupported");
  });

  test("Codex reports tokens but not cost, so a spend limit is not enforced", () => {
    const caps = harnessCapabilities(claude, "codex_app_server");
    expect(resolveRunPolicy(caps, { max_budget_usd: 2 }).budget_enforcement).toBe("none");
  });

  test("managed agents report cost, so Konductor holds the spend limit", () => {
    const caps = harnessCapabilities(claude, "managed_agents");
    expect(resolveRunPolicy(caps, { max_budget_usd: 2 }).budget_enforcement).toBe("konductor");
  });

  test("expected transport follows pin, managed environment, then manifest order", () => {
    expect(expectedTransport(claude, {})).toBe("claude_agent_sdk");
    expect(expectedTransport(claude, { transport: "tmux" })).toBe("tmux");
    expect(expectedTransport(claude, { environment: "managed" })).toBe("managed_agents");
    expect(expectedTransport(pi, {})).toBe("tmux");
  });
});

describe("validateProfile", () => {
  test("a plain profile is clean", () => {
    expect(validateProfile(profile(), claude, [])).toEqual([]);
  });

  test("an incompatible connection is an error", () => {
    const issues = validateProfile(profile({ provider_connection_id: "local" }), claude, [connection()]);
    expect(issues.map((issue) => [issue.field, issue.severity])).toContainEqual(["provider_connection_id", "error"]);
    const disabled = validateProfile(profile({ adapter: "pi", provider: "ollama", provider_connection_id: "local" }), pi, [connection({ enabled: false })]);
    expect(disabled[0]).toMatchObject({ field: "provider_connection_id", severity: "error" });
    const fine = validateProfile(profile({ adapter: "pi", provider: "ollama", provider_connection_id: "local", default_mcp: false }), pi, [connection()]);
    expect(fine).toEqual([]);
  });

  test("MCP on a harness without it, and limits nothing holds, are warnings", () => {
    const issues = validateProfile(profile({ adapter: "pi", limits: { max_budget_usd: 3 } }), pi, []);
    expect(issues.filter((issue) => issue.severity === "warning").map((issue) => issue.field).sort()).toEqual(["default_mcp", "limits.max_budget_usd"]);
    expect(issues.some((issue) => issue.severity === "error")).toBe(false);
  });

  test("effort must be one the transport accepts", () => {
    expect(validateProfile(profile({ effort: "minimal" }), claude, [])[0]).toMatchObject({ field: "effort", severity: "error" });
    expect(validateProfile(profile({ effort: "max" }), claude, [])).toEqual([]);
    expect(validateProfile(profile({ adapter: "pi", effort: "high", default_mcp: false }), pi, [])[0]).toMatchObject({ field: "effort", severity: "error" });
  });

  test("unknown provider, transport pins, and a missing harness are errors", () => {
    expect(validateProfile(profile({ provider: "openai" }), claude, [])[0]).toMatchObject({ field: "provider", severity: "error" });
    expect(validateProfile(profile({ transport: "codex_app_server" }), claude, [])[0]).toMatchObject({ field: "transport", severity: "error" });
    expect(validateProfile(profile(), null, [])[0]).toMatchObject({ field: "adapter", severity: "error" });
  });
});
