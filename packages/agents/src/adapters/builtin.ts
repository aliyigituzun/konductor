import type { AgentAdapterManifest } from "@konductor/schema";
import { AgentAdapterManifestSchema } from "@konductor/schema";
import { PI_MODELS } from "./pi-models.js";

const ANTHROPIC_MODELS = [
  { id: "claude-opus-5-6", title: "Claude Opus 5.6" },
  { id: "claude-sonnet-5-6", title: "Claude Sonnet 5.6" },
  { id: "claude-fable-5-2", title: "Claude Fable 5.2" },
  { id: "claude-haiku-5-5", title: "Claude Haiku 5.5" },
];
const OPENAI_MODELS = [
  { id: "gpt-6.3-astra", title: "GPT-6.3 Astra" },
  { id: "gpt-6.2-astra", title: "GPT-6.2 Astra" },
  { id: "gpt-6.2-sol", title: "GPT-6.2 Sol" },
  { id: "gpt-6.1-terra", title: "GPT-6.1 Terra" },
  { id: "gpt-6-luna", title: "GPT-6 Luna" },
];
const GOOGLE_MODELS = [
  { id: "gemini-4-neon", title: "Gemini 4 Neon" },
  { id: "gemini-4-hydrogen", title: "Gemini 4 Hydrogen" },
  { id: "gemini-3.8-flash", title: "Gemini 3.8 Flash" },
];

/**
 * The families Codex lists (codex-rs/models-manager/models.json, 0.180): the named
 * tiers from 5.6 on, and 5.5. OpenAI's chat, pro and healthcare models are not among them.
 */
const CODEX_MODELS = "^gpt-(5\\.5|(5\\.[6-9]|[6-9](\\.\\d+)?)-(astra|sol|terra|luna))$";

/** MiniMax chat models Pi runs: 2.7 and later. */
const MINIMAX_MODELS = "^(?!MiniMax-M2(\\.[0-5])?(-|$))";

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
 * `models` is what the picker shows offline. `models_match` and `hide_deprecated` narrow
 * a list to what the harness runs; `endpoint` is the base URL a new connection starts from.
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
        endpoint: "https://api.anthropic.com",
        models: ANTHROPIC_MODELS,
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
        models_match: CODEX_MODELS,
        endpoint: "https://api.openai.com/v1",
        models: OPENAI_MODELS,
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
        // Leaves out the deep-research agents, which are not chat models.
        models_match: "^(gemini|gemma)-",
        model_aliases: ["pro", "flash"],
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        models: GOOGLE_MODELS,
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
        endpoint: "https://api.anthropic.com",
        models: ANTHROPIC_MODELS,
      },
      {
        id: "openai",
        title: "OpenAI",
        models_catalog: "openai",
        endpoint: "https://api.openai.com/v1",
        models: OPENAI_MODELS,
      },
      {
        id: "google",
        title: "Google Gemini",
        models_catalog: "google",
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        models: GOOGLE_MODELS,
      },
      { id: "openai-codex", title: "OpenAI Codex subscription", models: [], models_catalog: "openai", models_match: CODEX_MODELS },
      { id: "github-copilot", title: "GitHub Copilot", models: [], models_catalog: "github-copilot", endpoint: "https://api.individual.githubcopilot.com" },
      { id: "openrouter", title: "OpenRouter", models: [], models_catalog: "openrouter", endpoint: "https://openrouter.ai/api/v1" },
      { id: "xai", title: "xAI", models: [], models_catalog: "xai", models_match: "^(?!grok-4\\.20)", endpoint: "https://api.x.ai/v1" },
      { id: "radius", title: "Radius", models: PI_MODELS["radius"], endpoint: "https://radius.pi.dev/v1" },
      // The endpoint names the account's own resource, so there is no usual one.
      { id: "azure", title: "Azure OpenAI", models: PI_MODELS["azure"] },
      { id: "amazon-bedrock", title: "Amazon Bedrock", models: [], models_catalog: "amazon-bedrock" },
      { id: "google-vertex", title: "Google Vertex AI", models: [], models_catalog: "google-vertex", models_match: "^gemini-" },
      { id: "google-ai-ultra", title: "Google AI Ultra subscription", models: PI_MODELS["google-ai-ultra"] },
      { id: "mistral", title: "Mistral", models: [], models_catalog: "mistral", endpoint: "https://api.mistral.ai/v1" },
      { id: "deepseek", title: "DeepSeek", models: [], models_catalog: "deepseek", hide_deprecated: true, endpoint: "https://api.deepseek.com" },
      { id: "groq", title: "Groq", models: [], models_catalog: "groq", endpoint: "https://api.groq.com/openai/v1" },
      { id: "cerebras", title: "Cerebras", models: [], models_catalog: "cerebras", endpoint: "https://api.cerebras.ai/v1" },
      { id: "nvidia", title: "NVIDIA NIM", models: [], models_catalog: "nvidia", endpoint: "https://integrate.api.nvidia.com/v1" },
      { id: "vercel-ai-gateway", title: "Vercel AI Gateway", models: [], models_catalog: "vercel", endpoint: "https://ai-gateway.vercel.sh/v1" },
      { id: "cloudflare-ai-gateway", title: "Cloudflare AI Gateway", models: PI_MODELS["cloudflare-ai-gateway"] },
      { id: "cloudflare-workers-ai", title: "Cloudflare Workers AI", models: [], models_catalog: "cloudflare-workers-ai" },
      { id: "opencode", title: "OpenCode Zen", models: [], models_catalog: "opencode", hide_deprecated: true, endpoint: "https://opencode.ai/inference/openai/v1" },
      { id: "opencode-go", title: "OpenCode Go", models: [], models_catalog: "opencode-go", hide_deprecated: true, endpoint: "https://opencode.ai/inference/go/openai/v1" },
      { id: "meta", title: "Meta", models: [], models_catalog: "meta", endpoint: "https://api.meta.ai/v1" },
      { id: "moonshotai", title: "Moonshot AI", models: [], models_catalog: "moonshotai", endpoint: "https://api.moonshot.ai/v1" },
      { id: "moonshotai-cn", title: "Moonshot AI (China)", models: [], models_catalog: "moonshotai-cn", endpoint: "https://api.moonshot.cn/v1" },
      { id: "zai", title: "ZAI Coding Plan", models: [], models_catalog: "zai-coding-plan", endpoint: "https://api.z.ai/api/coding/paas/v4" },
      { id: "zai-coding-cn", title: "ZAI Coding Plan (China)", models: [], models_catalog: "zhipuai-coding-plan", endpoint: "https://open.bigmodel.cn/api/coding/paas/v4" },
      { id: "kimi-coding", title: "Kimi For Coding", models: [], models_catalog: "kimi-code-plan-cn", endpoint: "https://api.kimi.com/coding/v1" },
      { id: "huggingface", title: "Hugging Face", models: [], models_catalog: "huggingface", endpoint: "https://router.huggingface.co/v1" },
      { id: "fireworks", title: "Fireworks", models: [], models_catalog: "fireworks-ai", endpoint: "https://api.fireworks.ai/inference/v1" },
      { id: "together", title: "Together AI", models: [], models_catalog: "togetherai", endpoint: "https://api.together.ai/v1" },
      { id: "baseten", title: "Baseten", models: [], models_catalog: "baseten", hide_deprecated: true, endpoint: "https://inference.baseten.co/v1" },
      { id: "ant-ling", title: "Ant Ling", models: PI_MODELS["ant-ling"], endpoint: "https://api.ant-ling.com/v1" },
      { id: "minimax", title: "MiniMax", models: [], models_catalog: "minimax", models_match: MINIMAX_MODELS, endpoint: "https://api.minimax.io/anthropic" },
      { id: "minimax-cn", title: "MiniMax (China)", models: [], models_catalog: "minimax-cn", models_match: MINIMAX_MODELS, endpoint: "https://api.minimaxi.com/anthropic" },
      { id: "qwen-token-plan", title: "Qwen Token Plan", models: [], models_catalog: "alibaba-token-plan", hide_deprecated: true, endpoint: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1" },
      { id: "qwen-token-plan-individual", title: "Qwen Token Plan (Individual)", models: PI_MODELS["qwen-token-plan-individual"], endpoint: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1" },
      { id: "qwen-token-plan-individual-cn", title: "Qwen Token Plan (Individual, China)", models: PI_MODELS["qwen-token-plan-individual-cn"], endpoint: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1" },
      { id: "qwen-token-plan-cn", title: "Qwen Token Plan (China)", models: [], models_catalog: "alibaba-token-plan-cn", hide_deprecated: true, endpoint: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1" },
      { id: "xiaomi", title: "Xiaomi MiMo", models: [], models_catalog: "xiaomi", endpoint: "https://api.xiaomimimo.com/v1" },
      { id: "xiaomi-token-plan-cn", title: "Xiaomi MiMo Token Plan (China)", models: [], models_catalog: "xiaomi-token-plan-cn", endpoint: "https://token-plan-cn.xiaomimimo.com/v1" },
      { id: "xiaomi-token-plan-ams", title: "Xiaomi MiMo Token Plan (Amsterdam)", models: [], models_catalog: "xiaomi-token-plan-ams", endpoint: "https://token-plan-ams.xiaomimimo.com/v1" },
      { id: "xiaomi-token-plan-sgp", title: "Xiaomi MiMo Token Plan (Singapore)", models: [], models_catalog: "xiaomi-token-plan-sgp", endpoint: "https://token-plan-sgp.xiaomimimo.com/v1" },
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
    // OpenCode drops retired models from every provider (checked with `opencode models`, 1.18).
    providers: [
      {
        id: "anthropic",
        title: "Anthropic",
        models_catalog: "anthropic",
        hide_deprecated: true,
        endpoint: "https://api.anthropic.com",
        models: ANTHROPIC_MODELS,
      },
      {
        id: "openai",
        title: "OpenAI",
        models_catalog: "openai",
        hide_deprecated: true,
        endpoint: "https://api.openai.com/v1",
        models: OPENAI_MODELS,
      },
      {
        id: "google",
        title: "Google",
        models_catalog: "google",
        hide_deprecated: true,
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        models: GOOGLE_MODELS,
      },
      { id: "openrouter", title: "OpenRouter", models: [], models_catalog: "openrouter", hide_deprecated: true, endpoint: "https://openrouter.ai/api/v1" },
      { id: "opencode", title: "OpenCode Zen", models: [], models_catalog: "opencode", hide_deprecated: true, endpoint: "https://opencode.ai/inference/openai/v1" },
      { id: "ollama", title: "Ollama (local)", models: [], endpoint: "http://127.0.0.1:11434/v1" },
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
