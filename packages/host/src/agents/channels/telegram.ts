import { randomInt } from "node:crypto";
import { readChatCursor, writeChatCursor } from "@konductor/store";
import { formatTelegram, telegramHtmlToPlain } from "./format.js";
import {
  type ChannelAdapter,
  type ChannelFile,
  type ChannelHandlers,
  type ChannelPlace,
  type ChannelUser,
  type InboundAction,
  type InboundMessage,
  type OutboundMessage,
  type ReplyStream,
} from "./types.js";

/**
 * Telegram Bot API adapter. Long polling on a local instance (no public URL),
 * webhooks on a server. Uses the agent-oriented Bot API features: topics in
 * private chats (a topic per session or task run), streaming drafts with a stop
 * button (`sendMessageDraft` + `stopped_message_generation`), ephemeral approval
 * prompts in groups, and managed bots (`managed_bot` + `getManagedBotToken`).
 * Each falls back to plain messages where a bot or chat does not support it.
 */

const MESSAGE_LIMIT = 4096;
const DOWNLOAD_LIMIT = 20 * 1024 * 1024;
const STREAM_THROTTLE_MS = 900;
/** Drafts vanish after about 30 seconds unless refreshed. */
const DRAFT_KEEPALIVE_MS = 15_000;
export const TELEGRAM_ALLOWED_UPDATES = ["message", "callback_query", "managed_bot", "stopped_message_generation", "my_chat_member"];

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class TelegramApiError extends Error {
  constructor(readonly method: string, readonly status: number, readonly description: string, readonly retryAfter: number | null) {
    super(`Telegram ${method} failed: ${description}`);
  }
}

function apiBase(): string {
  return (process.env["KONDUCTOR_TELEGRAM_API"] ?? "https://api.telegram.org").replace(/\/+$/, "");
}

/** A minimal Bot API client: JSON in, `result` out. The token never leaves this object. */
export class TelegramApi {
  constructor(private readonly token: string, private readonly fetcher: FetchLike = fetch) {}

  async call<T>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const response = await this.fetcher(`${apiBase()}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      ...(signal ? { signal } : {}),
    });
    const body = await response.json().catch(() => null) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } | null;
    if (!body?.ok) {
      throw new TelegramApiError(method, response.status, body?.description ?? `HTTP ${response.status}`, body?.parameters?.retry_after ?? null);
    }
    return body.result as T;
  }

  fileUrl(path: string): string {
    return `${apiBase()}/file/bot${this.token}/${path}`;
  }

  async fetchFile(path: string): Promise<Response> {
    return this.fetcher(this.fileUrl(path));
  }
}

/** What `getMe` returns: a User, plus the BotFullInfo flags on current Bot API versions. */
export type TelegramBotInfo = {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
  has_topics_enabled?: boolean;
  can_manage_bots?: boolean;
  can_join_groups?: boolean;
  can_read_all_group_messages?: boolean;
};

type TgUser = { id: number; is_bot?: boolean; first_name: string; last_name?: string; username?: string };
type TgChat = { id: number; type: "private" | "group" | "supergroup" | "channel"; title?: string; is_forum?: boolean };
type TgEntity = { type: string; offset: number; length: number; user?: TgUser };
type TgMessage = {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TgUser;
  chat: TgChat;
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  reply_to_message?: { from?: TgUser; message_id: number };
  document?: { file_id: string; file_name?: string; file_size?: number };
  photo?: Array<{ file_id: string; file_size?: number; width: number }>;
};
export type TgUpdate = {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage };
  stopped_message_generation?: { chat: TgChat; message_thread_id?: number; draft_id: number };
  managed_bot?: { user: TgUser; bot: TgUser };
};

/** Telegram refused the HTML: the call is retried once as plain text. */
export function isParseError(error: unknown): boolean {
  return error instanceof TelegramApiError && /can't parse entities|can't find end|unsupported start tag|unexpected end tag/i.test(error.description);
}

/**
 * Send formatted text (parse_mode HTML). If Telegram cannot parse it, the same call
 * goes again as plain text so a reply is never lost to a formatting mistake.
 */
export async function callFormatted<T>(api: TelegramApi, method: string, params: Record<string, unknown> & { text: string }): Promise<T> {
  try {
    return await api.call<T>(method, { ...params, parse_mode: "HTML" });
  } catch (error) {
    if (!isParseError(error)) throw error;
    return api.call<T>(method, { ...params, text: telegramHtmlToPlain(params.text) });
  }
}

const asChatId = (id: string): number | string => (/^-?\d+$/.test(id) ? Number(id) : id);

function user(from: TgUser): ChannelUser {
  return {
    external_user_id: String(from.id),
    username: from.username ?? null,
    display_name: [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || String(from.id),
  };
}

function keyboard(message: Pick<OutboundMessage, "buttons">): Record<string, unknown> | undefined {
  if (!message.buttons?.length) return undefined;
  return {
    inline_keyboard: message.buttons.map((row) => row.map((button) => ({ text: button.label, callback_data: button.data.slice(0, 64) }))),
  };
}

/** Convert one update into what the agent runtime understands; null for updates it ignores. */
export function parseTelegramUpdate(botId: string, bot: { id: number; username: string | null }, update: TgUpdate): { message?: InboundMessage; action?: InboundAction } | null {
  if (update.message) {
    const message = update.message;
    if (!message.from || message.from.is_bot && message.from.id === bot.id) return null;
    const direct = message.chat.type === "private";
    const raw = message.text ?? message.caption ?? "";
    const entities = message.entities ?? message.caption_entities ?? [];
    const handle = bot.username ? `@${bot.username}` : null;
    const mentioned = Boolean(handle && entities.some((entity) => entity.type === "mention" && raw.slice(entity.offset, entity.offset + entity.length).toLowerCase() === handle.toLowerCase()))
      || entities.some((entity) => entity.type === "text_mention" && entity.user?.id === bot.id);
    const command = raw.startsWith("/");
    // `/cmd@otherbot` is meant for another bot in the group.
    const commandTarget = raw.match(/^\/[a-z0-9_]+@([a-z0-9_]+)/i)?.[1] ?? null;
    if (command && commandTarget && bot.username && commandTarget.toLowerCase() !== bot.username.toLowerCase()) return null;
    const repliedToBot = message.reply_to_message?.from?.id === bot.id;
    let text = raw;
    if (handle) text = text.replace(new RegExp(`${handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "ig"), "").trim();
    const files: ChannelFile[] = [];
    if (message.document) files.push({ name: message.document.file_name ?? "file", size: message.document.file_size ?? null, ref: message.document.file_id });
    if (message.photo?.length) {
      const largest = [...message.photo].sort((a, b) => b.width - a.width)[0]!;
      files.push({ name: `photo-${message.message_id}.jpg`, size: largest.file_size ?? null, ref: largest.file_id });
    }
    return {
      message: {
        bot_id: botId,
        place: { chat_id: String(message.chat.id), thread_id: message.is_topic_message && message.message_thread_id ? String(message.message_thread_id) : null },
        chat_type: direct ? "direct" : "group",
        from: user(message.from),
        text,
        message_id: String(message.message_id),
        addressed: direct || mentioned || command || repliedToBot,
        files,
      },
    };
  }
  if (update.callback_query) {
    const query = update.callback_query;
    const message = query.message;
    return {
      action: {
        kind: "button",
        bot_id: botId,
        place: message
          ? { chat_id: String(message.chat.id), thread_id: message.is_topic_message && message.message_thread_id ? String(message.message_thread_id) : null }
          : { chat_id: String(query.from.id), thread_id: null },
        from: user(query.from),
        data: query.data ?? "",
        action_id: query.id,
        message_id: message ? String(message.message_id) : null,
      },
    };
  }
  if (update.stopped_message_generation) {
    const stop = update.stopped_message_generation;
    return {
      action: {
        kind: "stop",
        bot_id: botId,
        place: { chat_id: String(stop.chat.id), thread_id: stop.message_thread_id ? String(stop.message_thread_id) : null },
        stream_id: String(stop.draft_id),
      },
    };
  }
  if (update.managed_bot) {
    const { user: owner, bot: created } = update.managed_bot;
    return {
      action: {
        kind: "bot_created",
        bot_id: botId,
        owner: user(owner),
        created: { external_id: String(created.id), username: created.username ?? null, name: created.first_name },
      },
    };
  }
  return null;
}

export type TelegramAdapterOptions = {
  botId: string;
  token: string;
  /** Webhook delivery: the public URL Telegram posts to, and its secret header value. */
  webhook?: { url: string; secret: string } | null;
  fetcher?: FetchLike;
  log?: (line: string) => void;
};

export class TelegramAdapter implements ChannelAdapter {
  readonly kind = "telegram" as const;
  readonly botId: string;
  readonly api: TelegramApi;
  private info: TelegramBotInfo | null = null;
  private handlers: ChannelHandlers | null = null;
  private polling: AbortController | null = null;
  private stopped = false;
  private readonly log: (line: string) => void;

  constructor(private readonly options: TelegramAdapterOptions) {
    this.botId = options.botId;
    this.api = new TelegramApi(options.token, options.fetcher);
    this.log = options.log ?? ((line) => process.stderr.write(`[konductor telegram ${options.botId}] ${line}\n`));
  }

  get username(): string | null {
    return this.info?.username ?? null;
  }

  get botInfo(): TelegramBotInfo | null {
    return this.info;
  }

  async start(handlers: ChannelHandlers): Promise<void> {
    this.handlers = handlers;
    this.stopped = false;
    this.info = await this.api.call<TelegramBotInfo>("getMe");
    if (this.options.webhook) {
      await this.api.call("setWebhook", {
        url: this.options.webhook.url,
        secret_token: this.options.webhook.secret,
        allowed_updates: TELEGRAM_ALLOWED_UPDATES,
      });
      return;
    }
    // getUpdates does not work while a webhook is set.
    await this.api.call("deleteWebhook", { drop_pending_updates: false }).catch(() => {});
    void this.poll();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.polling?.abort();
    this.polling = null;
  }

  private async poll(): Promise<void> {
    let offset = Number((await readChatCursor(this.botId).catch(() => null)) ?? 0) || 0;
    let backoff = 1000;
    while (!this.stopped) {
      this.polling = new AbortController();
      try {
        const updates = await this.api.call<TgUpdate[]>("getUpdates", { offset, timeout: 30, allowed_updates: TELEGRAM_ALLOWED_UPDATES }, this.polling.signal);
        backoff = 1000;
        for (const update of updates) {
          offset = update.update_id + 1;
          await this.dispatch(update);
          await writeChatCursor(this.botId, String(offset)).catch(() => {});
        }
      } catch (error) {
        if (this.stopped) break;
        const wait = error instanceof TelegramApiError && error.retryAfter ? error.retryAfter * 1000 : backoff;
        this.log(`polling failed: ${error instanceof Error ? error.message : String(error)}; retrying in ${Math.round(wait / 1000)}s`);
        await Bun.sleep(wait);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  async handleWebhook(request: Request): Promise<Response> {
    if (!this.options.webhook || request.headers.get("x-telegram-bot-api-secret-token") !== this.options.webhook.secret) {
      return new Response("forbidden", { status: 403 });
    }
    const update = await request.json().catch(() => null) as TgUpdate | null;
    if (update) void this.dispatch(update).catch((error) => this.log(`update failed: ${error instanceof Error ? error.message : String(error)}`));
    return new Response("ok");
  }

  async dispatch(update: TgUpdate): Promise<void> {
    if (!this.handlers || !this.info) return;
    const parsed = parseTelegramUpdate(this.botId, { id: this.info.id, username: this.info.username ?? null }, update);
    try {
      if (parsed?.message) await this.handlers.onMessage(parsed.message);
      if (parsed?.action) await this.handlers.onAction(parsed.action);
    } catch (error) {
      this.log(`handler failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private target(place: ChannelPlace): Record<string, unknown> {
    return { chat_id: asChatId(place.chat_id), ...(place.thread_id ? { message_thread_id: Number(place.thread_id) } : {}) };
  }

  async send(place: ChannelPlace, message: OutboundMessage): Promise<{ message_id: string }> {
    return this.sendHtml(place, formatTelegram(message.text || " ", MESSAGE_LIMIT), message);
  }

  /** Send already-formatted HTML chunks; buttons go on the last one. */
  async sendHtml(place: ChannelPlace, chunks: string[], message: Omit<OutboundMessage, "text">): Promise<{ message_id: string }> {
    let last = "";
    for (let index = 0; index < chunks.length; index += 1) {
      const final = index === chunks.length - 1;
      const params = {
        ...this.target(place),
        text: chunks[index]!,
        ...(final && keyboard(message) ? { reply_markup: keyboard(message) } : {}),
      };
      if (message.visible_to && place.chat_id.startsWith("-")) {
        // Groups: show only to one person where Telegram can.
        try {
          const sent = await callFormatted<{ message_id: number }>(this.api, "sendMessage", { ...params, ephemeral_message_parameters: { receiver_user_id: Number(message.visible_to) } });
          last = String(sent.message_id);
          continue;
        } catch {
          // Not supported for this chat or member: fall through to a normal message.
        }
      }
      const sent = await callFormatted<{ message_id: number }>(this.api, "sendMessage", params);
      last = String(sent.message_id);
    }
    return { message_id: last };
  }

  async edit(place: ChannelPlace, messageId: string, message: OutboundMessage): Promise<void> {
    await this.editHtml(place, messageId, formatTelegram(message.text || " ", MESSAGE_LIMIT)[0]!, message);
  }

  /** Edit a message to already-formatted HTML. */
  async editHtml(place: ChannelPlace, messageId: string, html: string, message: Omit<OutboundMessage, "text">): Promise<void> {
    await callFormatted(this.api, "editMessageText", {
      chat_id: asChatId(place.chat_id),
      message_id: Number(messageId),
      text: html,
      ...(keyboard(message) ? { reply_markup: keyboard(message) } : { reply_markup: { inline_keyboard: [] } }),
    }).catch((error) => {
      if (!(error instanceof TelegramApiError && /not modified/i.test(error.description))) throw error;
    });
  }

  stream(place: ChannelPlace): ReplyStream {
    return new TelegramStream(this, place);
  }

  async openThread(chatId: string, title: string): Promise<ChannelPlace | null> {
    try {
      const topic = await this.api.call<{ message_thread_id: number }>("createForumTopic", { chat_id: asChatId(chatId), name: title.slice(0, 128) || "Konductor" });
      return { chat_id: chatId, thread_id: String(topic.message_thread_id) };
    } catch {
      // Topics are off for this bot (BotFather or setMySettings) or the group is not a forum.
      return null;
    }
  }

  async askApproval(place: ChannelPlace, request: { summary: string; data_prefix: string; approver: string | null }): Promise<{ message_id: string }> {
    return this.send(place, {
      text: request.summary,
      buttons: [[{ label: "Approve", data: `${request.data_prefix}:a`, style: "success" }, { label: "Deny", data: `${request.data_prefix}:d`, style: "danger" }]],
      visible_to: place.chat_id.startsWith("-") ? request.approver : null,
    });
  }

  linkUrl(token: string): string | null {
    return this.username ? `https://t.me/${this.username}?start=${encodeURIComponent(token)}` : null;
  }

  async directPlace(externalUserId: string): Promise<ChannelPlace | null> {
    // A bot's private chat with a user has the user's id.
    return { chat_id: externalUserId, thread_id: null };
  }

  async ack(actionId: string, text?: string): Promise<void> {
    await this.api.call("answerCallbackQuery", { callback_query_id: actionId, ...(text ? { text: text.slice(0, 200) } : {}) }).catch(() => {});
  }

  async download(file: ChannelFile): Promise<Uint8Array | null> {
    if (file.size !== null && file.size > DOWNLOAD_LIMIT) return null;
    const info = await this.api.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: file.ref });
    if (!info.file_path || (info.file_size ?? 0) > DOWNLOAD_LIMIT) return null;
    const response = await this.api.fetchFile(info.file_path);
    if (!response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  }

  async setCommands(commands: Array<{ command: string; description: string }>): Promise<void> {
    await this.api.call("setMyCommands", { commands: commands.slice(0, 100).map((item) => ({ command: item.command, description: item.description.slice(0, 256) || item.command })) });
  }
}

/**
 * A streaming reply. Private chats get native drafts with a stop button; where a
 * draft is refused (groups, older clients) it falls back to one message edited in
 * place with a Stop button.
 */
class TelegramStream implements ReplyStream {
  readonly id: string;
  private mode: "draft" | "message" = "draft";
  private messageId: string | null = null;
  private text = "";
  private lastSent = "";
  private lastAt = 0;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly adapter: TelegramAdapter, private readonly place: ChannelPlace) {
    this.id = String(randomInt(1, 2 ** 31 - 1));
    if (place.chat_id.startsWith("-")) this.mode = "message";
  }

  /** The reply so far as Telegram HTML; a long one shows its last part. */
  private preview(): string {
    const chunks = formatTelegram(this.text.trim() || "…", MESSAGE_LIMIT - 10);
    return chunks.length > 1 ? `…\n${chunks.at(-1)!}` : chunks[0]!;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(work).catch(() => {});
    return this.chain;
  }

  private async push(): Promise<void> {
    if (this.closed) return;
    const text = this.preview();
    if (text === this.lastSent && this.mode === "message") return;
    this.lastAt = Date.now();
    this.lastSent = text;
    const target = { chat_id: asChatId(this.place.chat_id), ...(this.place.thread_id ? { message_thread_id: Number(this.place.thread_id) } : {}) };
    if (this.mode === "draft") {
      try {
        await callFormatted(this.adapter.api, "sendMessageDraft", { ...target, draft_id: Number(this.id), text, can_stop: true });
        if (!this.keepalive) this.keepalive = setInterval(() => void this.enqueue(() => this.push()), DRAFT_KEEPALIVE_MS);
        return;
      } catch {
        this.mode = "message";
      }
    }
    const stop = { buttons: [[{ label: "Stop", data: `stop:${this.id}` }]] };
    if (!this.messageId) {
      const sent = await this.adapter.sendHtml(this.place, [text], stop);
      this.messageId = sent.message_id;
    } else {
      await this.adapter.editHtml(this.place, this.messageId, text, stop);
    }
  }

  async update(text: string): Promise<void> {
    if (this.closed) return;
    this.text = text;
    const wait = STREAM_THROTTLE_MS - (Date.now() - this.lastAt);
    if (wait <= 0) {
      await this.enqueue(() => this.push());
      return;
    }
    if (!this.pending) {
      this.pending = setTimeout(() => {
        this.pending = null;
        void this.enqueue(() => this.push());
      }, wait);
    }
  }

  private clearTimers(): void {
    if (this.pending) clearTimeout(this.pending);
    if (this.keepalive) clearInterval(this.keepalive);
    this.pending = null;
    this.keepalive = null;
  }

  async finish(message: OutboundMessage): Promise<void> {
    this.clearTimers();
    await this.enqueue(async () => {
      this.closed = true;
      if (this.mode === "message" && this.messageId) {
        const [first, ...rest] = formatTelegram(message.text || " ", MESSAGE_LIMIT);
        await this.adapter.editHtml(this.place, this.messageId, first!, rest.length ? {} : { buttons: message.buttons ?? [] });
        if (rest.length) await this.adapter.sendHtml(this.place, rest, message);
        return;
      }
      // A draft is replaced by sending the real message.
      await this.adapter.send(this.place, message);
    });
  }

  async cancel(): Promise<void> {
    this.clearTimers();
    await this.enqueue(async () => {
      this.closed = true;
      if (this.mode === "message" && this.messageId) {
        await this.adapter.api.call("deleteMessage", { chat_id: asChatId(this.place.chat_id), message_id: Number(this.messageId) }).catch(() => {});
      }
    });
  }
}

/**
 * Managed bots: what a manager bot can do for the instance. Creation itself happens
 * in Telegram: the member opens `newBotLink` and confirms; the manager then
 * receives a `managed_bot` update and fetches the new bot's token.
 */
export function newBotLink(managerUsername: string, suggestedUsername: string, name: string): string {
  return `https://t.me/newbot/${managerUsername}/${suggestedUsername}?name=${encodeURIComponent(name)}`;
}

/** A Telegram username for an agent's bot: 5-32 characters ending in "bot". */
export function suggestBotUsername(agentId: string, instanceTag: string): string {
  const base = `${agentId}_${instanceTag}`.replace(/[^a-z0-9_]/gi, "_").replace(/_+/g, "_").slice(0, 28);
  return `${base}_bot`.replace(/^_+/, "");
}

export async function getManagedBotToken(manager: TelegramApi, botUserId: string): Promise<string> {
  return manager.call<string>("getManagedBotToken", { user_id: Number(botUserId) });
}

/** Turn on private-chat topics (and, for a manager, bot management) without BotFather. */
export async function configureBotSettings(api: TelegramApi, settings: { topics?: boolean; manageBots?: boolean }): Promise<boolean> {
  const params: Record<string, unknown> = {};
  if (settings.topics !== undefined) {
    params["has_topics_enabled"] = settings.topics;
    params["allows_users_to_create_topics"] = false;
  }
  if (settings.manageBots !== undefined) params["can_manage_bots"] = settings.manageBots;
  if (Object.keys(params).length === 0) return true;
  try {
    await api.call("setMySettings", params);
    return true;
  } catch {
    return false;
  }
}
