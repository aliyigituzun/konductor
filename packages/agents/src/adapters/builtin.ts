import type { AgentAdapterManifest } from "@konductor/schema";
import { AgentAdapterManifestSchema } from "@konductor/schema";

/**
 * Adapters that ship with Konductor.
 *
 * These are plain data: adding an agent needs a manifest, not a code change. Drop a
 * JSON file into ~/.konductor/adapters/ or <repo>/.konductor/adapters/ and it is
 * picked up alongside these.
 *
 * `verified` records whether the invocation flags were checked against the real CLI.
 * Unverified adapters still run, but `konductor doctor` and `konductor adapters
 * list` flag them, so a wrong flag reads as a known gap rather than a mystery.
 *
 * `providers` encodes which model providers a harness can drive. Claude Code, Codex
 * and Gemini CLI are each bound to their vendor; Pi and OpenCode route to several.
 * The model lists are catalogs for the picker — any model id a profile names is
 * passed through. `models_catalog` names the provider in the models.dev catalog,
 * whose current list replaces `models` when it can be read (../models/catalog.ts);
 * `models` is what the picker shows offline.
 *
 * On placeholders in `args`, see `resolveArgs` in ../invoke.ts.
 */
const MANIFESTS: unknown[] = [
  {
    id: "claude_code",
    title: "Claude Code",
    binary: "claude",
    homepage: "https://claude.com/claude-code",
    verified: true,
    detect: ["--version"],
    launch: { args: ["--model", "{{model}}"] },
    resume: { args: ["--resume", "{{session_id}}"] },
    // Structured transport: the Claude Agent SDK drives the CLI (verified against
    // @anthropic-ai/claude-agent-sdk 0.3.x). Takeover reopens the same session
    // interactively with the verified `--resume` flag.
    transports: [
      { kind: "claude_agent_sdk", argv: [], takeover_args: ["--resume", "{{session_id}}"], options: {} },
    ],
    providers: [
      {
        id: "anthropic",
        title: "Anthropic",
        model_aliases: ["fable", "opus", "sonnet", "haiku"],
        models_catalog: "anthropic",
        models: [
          { id: "claude-fable-5-2", title: "Claude Fable 5.2" },
          { id: "claude-opus-5-5", title: "Claude Opus 5.5" },
          { id: "claude-sonnet-5-5", title: "Claude Sonnet 5.5" },
          { id: "claude-haiku-5-5", title: "Claude Haiku 5.5" },
        ],
      },
    ],
    model_format: "id",
    // Claude Code reads its subagent model from this variable; the other built-ins
    // have no verified hook, so their orchestration limits travel in the brief only.
    subagents: { model_env: "CLAUDE_CODE_SUBAGENT_MODEL" },
    mcp: { kind: "mcp_json" },
    telemetry: { kind: "otel_env" },
    submit_key: "\r",
    ready_delay_ms: 2500,
    screen: {
      // Claude Code renders permission prompts as a bordered numbered choice list.
      blocked: [
        // Every Claude Code choice dialog ends with this footer, whatever it is
        // asking — permission, first-run trust, or MCP server approval. Matching the
        // footer rather than each question keeps this from going stale.
        "Enter to confirm",
        "Do you want to proceed\\?",
        "Do you want to make this edit",
        "Yes, and don't ask again",
        "Is this a project you created or one you trust",
      ],
      // Printed only while a turn is in flight, and it sits in the same footer as
      // the idle marker below — which is exactly why it has to win.
      working: ["esc to interrupt"],
      // The permission-mode footer sits under the input box when Claude Code is
      // waiting for you.
      idle: ["shift\\+tab to cycle", "\\? for shortcuts"],
      done: [],
    },
  },
  {
    id: "codex",
    title: "OpenAI Codex CLI",
    binary: "codex",
    homepage: "https://github.com/openai/codex",
    // Flags written from published docs, not verified against the binary.
    verified: false,
    detect: ["--version"],
    launch: { args: ["--model", "{{model}}"] },
    resume: { args: ["resume", "{{session_id}}"] },
    // `codex app-server` (JSON-RPC over stdio) verified against the openai/codex
    // app-server protocol schema; `codex resume <id>` is from published docs and
    // not run against the binary.
    transports: [
      { kind: "codex_app_server", argv: ["app-server"], takeover_args: ["resume", "{{session_id}}"], options: {} },
    ],
    providers: [
      {
        id: "openai",
        title: "OpenAI",
        models_catalog: "openai",
        models: [
          { id: "gpt-6.2-astra", title: "GPT-6.2 Astra" },
          { id: "gpt-6.2-sol", title: "GPT-6.2 Sol" },
          { id: "gpt-6.1-terra", title: "GPT-6.1 Terra" },
          { id: "gpt-6-luna", title: "GPT-6 Luna" },
        ],
      },
    ],
    model_format: "id",
    mcp: { kind: "codex_toml" },
    telemetry: { kind: "none" },
    submit_key: "\r",
    ready_delay_ms: 2500,
    screen: {
      blocked: ["Allow command\\?", "\\[y/n\\]", "Do you want to"],
      idle: ["send a message", "Ctrl\\+C to exit"],
      done: [],
    },
  },
  {
    id: "gemini_cli",
    title: "Gemini CLI",
    binary: "gemini",
    homepage: "https://github.com/google-gemini/gemini-cli",
    // Flags written from published docs, not verified against the binary.
    verified: false,
    detect: ["--version"],
    launch: { args: ["--model", "{{model}}"] },
    resume: null,
    // ACP mode is `--acp` per the Gemini CLI docs (older releases used
    // `--experimental-acp`). Unverified against the binary, as is `--resume <id>`
    // for takeover.
    transports: [
      {
        kind: "acp",
        argv: ["--acp", "--model", "{{model}}"],
        takeover_args: ["--resume", "{{session_id}}"],
        options: {},
      },
    ],
    providers: [
      {
        id: "google",
        title: "Google",
        models_catalog: "google",
        models: [
          { id: "gemini-4-neon", title: "Gemini 4 Neon" },
          { id: "gemini-4-hydrogen", title: "Gemini 4 Hydrogen" },
          { id: "gemini-3.8-flash", title: "Gemini 3.8 Flash" },
        ],
      },
    ],
    model_format: "id",
    mcp: { kind: "gemini_settings" },
    telemetry: { kind: "none" },
    submit_key: "\r",
    ready_delay_ms: 2500,
    screen: {
      blocked: ["Allow execution", "Apply this change\\?", "\\(Y/n\\)", "Yes, allow"],
      idle: ["Type your message", "\\? for shortcuts"],
      done: [],
    },
  },
  {
    id: "pi",
    title: "Pi",
    binary: "pi",
    homepage: "https://pi.dev/",
    // Flags are taken from the official CLI reference, but the binary is not part
    // of Konductor's test environment, so this remains explicitly unverified.
    verified: false,
    detect: ["--version"],
    launch: { args: ["--provider", "{{provider}}", "--model", "{{model}}"] },
    resume: { args: ["--session", "{{session_id}}"] },
    providers: [
      {
        id: "anthropic",
        title: "Anthropic",
        models_catalog: "anthropic",
        models: [
          { id: "claude-fable-5-2", title: "Claude Fable 5.2" },
          { id: "claude-opus-5-5", title: "Claude Opus 5.5" },
          { id: "claude-sonnet-5-5", title: "Claude Sonnet 5.5" },
          { id: "claude-haiku-5-5", title: "Claude Haiku 5.5" },
        ],
      },
      {
        id: "openai",
        title: "OpenAI",
        models_catalog: "openai",
        models: [
          { id: "gpt-6.2-astra", title: "GPT-6.2 Astra" },
          { id: "gpt-6.2-sol", title: "GPT-6.2 Sol" },
          { id: "gpt-6.1-terra", title: "GPT-6.1 Terra" },
          { id: "gpt-6-luna", title: "GPT-6 Luna" },
        ],
      },
      {
        id: "google",
        title: "Google Gemini",
        models_catalog: "google",
        models: [
          { id: "gemini-4-neon", title: "Gemini 4 Neon" },
          { id: "gemini-4-hydrogen", title: "Gemini 4 Hydrogen" },
          { id: "gemini-3.8-flash", title: "Gemini 3.8 Flash" },
        ],
      },
      { id: "openai-codex", title: "OpenAI Codex subscription", models: [] },
      { id: "github-copilot", title: "GitHub Copilot", models: [], models_catalog: "github-copilot" },
      { id: "openrouter", title: "OpenRouter", models: [], models_catalog: "openrouter" },
      { id: "xai", title: "xAI", models: [], models_catalog: "xai" },
      { id: "radius", title: "Radius", models: [] },
      { id: "azure-openai-responses", title: "Azure OpenAI Responses", models: [], models_catalog: "azure" },
      { id: "amazon-bedrock", title: "Amazon Bedrock", models: [], models_catalog: "amazon-bedrock" },
      { id: "mistral", title: "Mistral", models: [], models_catalog: "mistral" },
      { id: "deepseek", title: "DeepSeek", models: [], models_catalog: "deepseek" },
      { id: "groq", title: "Groq", models: [], models_catalog: "groq" },
      { id: "cerebras", title: "Cerebras", models: [], models_catalog: "cerebras" },
      { id: "nvidia", title: "NVIDIA NIM", models: [], models_catalog: "nvidia" },
      { id: "vercel-ai-gateway", title: "Vercel AI Gateway", models: [], models_catalog: "vercel" },
      { id: "cloudflare-ai-gateway", title: "Cloudflare AI Gateway", models: [], models_catalog: "cloudflare-ai-gateway" },
      { id: "cloudflare-workers-ai", title: "Cloudflare Workers AI", models: [], models_catalog: "cloudflare-workers-ai" },
      { id: "opencode", title: "OpenCode Zen", models: [], models_catalog: "opencode" },
      { id: "opencode-go", title: "OpenCode Go", models: [], models_catalog: "opencode-go" },
      { id: "zai", title: "ZAI Coding Plan", models: [], models_catalog: "zai-coding-plan" },
      { id: "zai-coding-cn", title: "ZAI Coding Plan (China)", models: [] },
      { id: "kimi-coding", title: "Kimi For Coding", models: [] },
      { id: "huggingface", title: "Hugging Face", models: [], models_catalog: "huggingface" },
      { id: "fireworks", title: "Fireworks", models: [], models_catalog: "fireworks-ai" },
      { id: "together", title: "Together AI", models: [], models_catalog: "togetherai" },
      { id: "baseten", title: "Baseten", models: [], models_catalog: "baseten" },
      { id: "ant-ling", title: "Ant Ling", models: [] },
      { id: "minimax", title: "MiniMax", models: [], models_catalog: "minimax" },
      { id: "minimax-cn", title: "MiniMax (China)", models: [], models_catalog: "minimax-cn" },
      { id: "qwen-token-plan", title: "Qwen Token Plan", models: [] },
      { id: "qwen-token-plan-individual", title: "Qwen Token Plan (Individual)", models: [] },
      { id: "qwen-token-plan-cn", title: "Qwen Token Plan (China)", models: [] },
      { id: "xiaomi", title: "Xiaomi MiMo", models: [], models_catalog: "xiaomi" },
      { id: "xiaomi-token-plan-cn", title: "Xiaomi MiMo Token Plan (China)", models: [], models_catalog: "xiaomi-token-plan-cn" },
      { id: "xiaomi-token-plan-ams", title: "Xiaomi MiMo Token Plan (Amsterdam)", models: [], models_catalog: "xiaomi-token-plan-ams" },
      { id: "xiaomi-token-plan-sgp", title: "Xiaomi MiMo Token Plan (Singapore)", models: [], models_catalog: "xiaomi-token-plan-sgp" },
    ],
    model_format: "id",
    // Installed into Konductor's isolated Pi home by `konductor adapters setup pi`.
    mcp: { kind: "pi_mcp_json" },
    telemetry: { kind: "none" },
    submit_key: "\r",
    ready_delay_ms: 2500,
    screen: {
      // Pi has no built-in permission popups.
      blocked: [],
      // The built-in editor border shows this only while a turn is active.
      working: ["\\bWorking\\b"],
      // The stable footer always includes context usage (for example 4.2%/200k).
      idle: ["(?:\\?|\\d+(?:\\.\\d+)?%)/\\d+(?:\\.\\d+)?[kM]?"],
      done: [],
    },
  },
  {
    id: "opencode",
    title: "OpenCode",
    binary: "opencode",
    homepage: "https://opencode.ai",
    // Flags written from published docs, not verified against the binary.
    verified: false,
    detect: ["--version"],
    launch: { args: ["--model", "{{model}}"] },
    resume: { args: ["--session", "{{session_id}}"] },
    // `opencode acp` and `--session <id>` verified against `opencode --help`
    // (local install). The ACP subcommand takes no model flag; the driver
    // sets the model through the session's config option. It also opens an HTTP server whose default port is
    // 4096, the Konductor host's own: left alone it takes 127.0.0.1:4096 and every
    // dashboard call lands in OpenCode, so it is always given a free port.
    transports: [
      { kind: "acp", argv: ["acp", "--port", "{{free_port}}"], takeover_args: ["--session", "{{session_id}}"], options: {} },
    ],
    providers: [
      {
        id: "anthropic",
        title: "Anthropic",
        models_catalog: "anthropic",
        models: [
          { id: "claude-fable-5-2", title: "Claude Fable 5.2" },
          { id: "claude-opus-5-5", title: "Claude Opus 5.5" },
          { id: "claude-sonnet-5-5", title: "Claude Sonnet 5.5" },
          { id: "claude-haiku-5-5", title: "Claude Haiku 5.5" },
        ],
      },
      {
        id: "openai",
        title: "OpenAI",
        models_catalog: "openai",
        models: [
          { id: "gpt-6.2-astra", title: "GPT-6.2 Astra" },
          { id: "gpt-6.2-sol", title: "GPT-6.2 Sol" },
          { id: "gpt-6.1-terra", title: "GPT-6.1 Terra" },
          { id: "gpt-6-luna", title: "GPT-6 Luna" },
        ],
      },
      {
        id: "google",
        title: "Google",
        models_catalog: "google",
        models: [
          { id: "gemini-4-neon", title: "Gemini 4 Neon" },
          { id: "gemini-4-hydrogen", title: "Gemini 4 Hydrogen" },
          { id: "gemini-3.8-flash", title: "Gemini 3.8 Flash" },
        ],
      },
      { id: "openrouter", title: "OpenRouter", models: [], models_catalog: "openrouter" },
      { id: "opencode", title: "OpenCode Zen", models: [], models_catalog: "opencode" },
      { id: "ollama", title: "Ollama (local)", models: [] },
    ],
    model_format: "provider/id",
    mcp: { kind: "opencode_json" },
    telemetry: { kind: "none" },
    submit_key: "\r",
    ready_delay_ms: 2500,
    screen: {
      blocked: ["permission", "Allow\\?", "\\[y/n\\]"],
      idle: ["ctrl\\+c", "/help"],
      done: [],
    },
  },
];

export function builtinAdapters(): AgentAdapterManifest[] {
  return MANIFESTS.map((raw) => AgentAdapterManifestSchema.parse(raw));
}
