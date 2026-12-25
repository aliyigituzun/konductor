import {
  chunkText,
  type ChannelAdapter,
  type ChannelFile,
  type ChannelHandlers,
  type ChannelPlace,
  type OutboundMessage,
  type ReplyStream,
  type SpeakerIdentity,
} from "./types.js";
import type { FetchLike } from "./telegram.js";
import { chunkSlack, markdownToSlack } from "./format.js";

/** Markdown to mrkdwn messages under Slack's limit, code blocks kept whole per message. */
function formatSlack(markdown: string, limit: number): string[] {
  const chunks = chunkSlack(markdownToSlack(markdown || " ") || " ", limit, chunkText).filter((chunk) => chunk.trim());
  return chunks.length ? chunks : [" "];
}

/**
 * Slack adapter: one app the customer creates in their own workspace from
 * Konductor's manifest, connected over Socket Mode (no public endpoint, no
 * Marketplace review). The app speaks as each agent by name and icon
 * (`chat:write.customize`). A thread under a root message is the Slack form of a
 * topic per session or task run.
 */

const TEXT_LIMIT = 3500;
const STREAM_THROTTLE_MS = 1200;

export class SlackApiError extends Error {
  constructor(readonly method: string, readonly code: string) {
    super(`Slack ${method} failed: ${code}`);
  }
}

function apiBase(): string {
  return (process.env["KONDUCTOR_SLACK_API"] ?? "https://slack.com/api").replace(/\/+$/, "");
}

export class SlackApi {
  constructor(private readonly token: string, private readonly fetcher: FetchLike = fetch) {}

  async call<T extends Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const response = await this.fetcher(`${apiBase()}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${this.token}` },
      body: JSON.stringify(params),
    });
    const body = await response.json().catch(() => null) as (T & { ok?: boolean; error?: string }) | null;
    if (!body?.ok) throw new SlackApiError(method, body?.error ?? `http_${response.status}`);
    return body;
  }

  async fetchPrivate(url: string): Promise<Response> {
    return this.fetcher(url, { headers: { Authorization: `Bearer ${this.token}` } });
  }
}

/** The app manifest a customer pastes into api.slack.com → Create New App → From a manifest. */
export function slackAppManifest(name = "Konductor"): Record<string, unknown> {
  return {
    display_information: { name, description: "Konductor agents in your workspace." },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: name, always_online: true },
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read",
          "channels:history",
          "groups:history",
          "im:history",
          "im:read",
          "im:write",
          "mpim:history",
          "chat:write",
          "chat:write.customize",
          "files:read",
          "users:read",
        ],
      },
    },
    settings: {
      event_subscriptions: { bot_events: ["app_mention", "message.channels", "message.groups", "message.im", "message.mpim"] },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

type SlackFile = { id: string; name?: string; size?: number; url_private_download?: string };
type SlackMessageEvent = {
  type: "message" | "app_mention";
  subtype?: string;
  channel: string;
  channel_type?: "im" | "channel" | "group" | "mpim";
  user?: string;
  bot_id?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  files?: SlackFile[];
};
type SlackEnvelope = {
  envelope_id?: string;
  type: "hello" | "disconnect" | "events_api" | "interactive" | "slash_commands";
  payload?: {
    team_id?: string;
    event?: SlackMessageEvent;
    type?: string;
    user?: { id: string; username?: string; name?: string; team_id?: string };
    channel?: { id: string };
    container?: { message_ts?: string; thread_ts?: string; channel_id?: string };
    message?: { ts: string; thread_ts?: string };
    actions?: Array<{ action_id: string; value?: string }>;
    trigger_id?: string;
  };
};

function blocks(message: OutboundMessage): unknown[] | undefined {
  if (!message.buttons?.length) return undefined;
  return [
    { type: "section", text: { type: "mrkdwn", text: message.text.slice(0, 2900) || " " } },
    ...message.buttons.map((row, index) => ({
      type: "actions",
      block_id: `konductor_${index}`,
      elements: row.map((button, column) => ({
        type: "button",
        action_id: `konductor_${index}_${column}`,
        text: { type: "plain_text", text: button.label.slice(0, 75) },
        value: button.data.slice(0, 2000),
        ...(button.style === "danger" ? { style: "danger" } : button.style === "success" || button.style === "primary" ? { style: "primary" } : {}),
      })),
    })),
  ];
}

export type SlackAdapterOptions = {
  botId: string;
  botToken: string;
  appToken: string;
  fetcher?: FetchLike;
  /** Injectable for tests. */
  socketFactory?: (url: string) => WebSocket;
  log?: (line: string) => void;
};

export class SlackAdapter implements ChannelAdapter {
  readonly kind = "slack" as const;
  readonly botId: string;
  readonly api: SlackApi;
  private readonly appApi: SlackApi;
  private handlers: ChannelHandlers | null = null;
  private socket: WebSocket | null = null;
  private stopped = false;
  private botUserId: string | null = null;
  private teamId: string | null = null;
  private readonly log: (line: string) => void;

  constructor(private readonly options: SlackAdapterOptions) {
    this.botId = options.botId;
    this.api = new SlackApi(options.botToken, options.fetcher);
    this.appApi = new SlackApi(options.appToken, options.fetcher);
    this.log = options.log ?? ((line) => process.stderr.write(`[konductor slack ${options.botId}] ${line}\n`));
  }

  async identity(): Promise<{ team_id: string; bot_user_id: string; team: string | null }> {
    const auth = await this.api.call<{ team_id: string; user_id: string; team?: string }>("auth.test");
    this.teamId = auth.team_id;
    this.botUserId = auth.user_id;
    return { team_id: auth.team_id, bot_user_id: auth.user_id, team: auth.team ?? null };
  }

  async start(handlers: ChannelHandlers): Promise<void> {
    this.handlers = handlers;
    this.stopped = false;
    await this.identity();
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.socket?.close();
    this.socket = null;
  }

  private async connect(): Promise<void> {
    const { url } = await this.appApi.call<{ url: string }>("apps.connections.open");
    const socket = this.options.socketFactory ? this.options.socketFactory(url) : new WebSocket(url);
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      void this.receive(String(event.data)).catch((error) => this.log(`event failed: ${error instanceof Error ? error.message : String(error)}`));
    });
    socket.addEventListener("close", () => {
      if (this.stopped || this.socket !== socket) return;
      this.log("socket closed; reconnecting");
      setTimeout(() => void this.connect().catch((error) => this.log(`reconnect failed: ${error instanceof Error ? error.message : String(error)}`)), 2000);
    });
  }

  /** One Socket Mode envelope: acknowledge first, then handle. */
  async receive(raw: string): Promise<void> {
    const envelope = JSON.parse(raw) as SlackEnvelope;
    if (envelope.envelope_id) this.socket?.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    if (envelope.type === "disconnect") {
      this.socket?.close();
      return;
    }
    if (!this.handlers || !envelope.payload) return;
    const payload = envelope.payload;
    const team = payload.team_id ?? payload.user?.team_id ?? this.teamId ?? "T";
    if (envelope.type === "events_api" && payload.event) {
      const event = payload.event;
      if (event.bot_id || !event.user) return;
      if (event.subtype && event.subtype !== "file_share" && event.subtype !== "thread_broadcast") return;
      const mention = this.botUserId ? `<@${this.botUserId}>` : null;
      // A channel message that mentions the app also arrives as app_mention; handle that one.
      if (event.type === "message" && event.channel_type !== "im" && mention && event.text?.includes(mention)) return;
      const direct = event.channel_type === "im";
      const text = (event.text ?? "").replace(mention ? new RegExp(mention.replace(/[|<>@]/g, "\\$&"), "g") : /$^/, "").trim();
      await this.handlers.onMessage({
        bot_id: this.botId,
        place: { chat_id: event.channel, thread_id: event.thread_ts ?? null },
        chat_type: direct ? "direct" : "group",
        from: { external_user_id: `${team}:${event.user}`, username: null, display_name: event.user },
        text,
        message_id: event.ts,
        addressed: direct || event.type === "app_mention",
        files: (event.files ?? []).map((file) => ({ name: file.name ?? file.id, size: file.size ?? null, ref: file.url_private_download ?? "" })),
      });
      return;
    }
    if (envelope.type === "interactive" && payload.type === "block_actions" && payload.actions?.length && payload.user) {
      const channel = payload.channel?.id ?? payload.container?.channel_id ?? "";
      await this.handlers.onAction({
        kind: "button",
        bot_id: this.botId,
        place: { chat_id: channel, thread_id: payload.message?.thread_ts ?? payload.container?.thread_ts ?? null },
        from: { external_user_id: `${team}:${payload.user.id}`, username: payload.user.username ?? null, display_name: payload.user.name ?? payload.user.id },
        data: payload.actions[0]!.value ?? "",
        action_id: payload.trigger_id ?? envelope.envelope_id ?? "",
        message_id: payload.message?.ts ?? payload.container?.message_ts ?? null,
      });
    }
  }

  private speaker(as?: SpeakerIdentity): Record<string, unknown> {
    return as ? { username: as.name, ...(as.icon_url ? { icon_url: as.icon_url } : {}) } : {};
  }

  async send(place: ChannelPlace, message: OutboundMessage, as?: SpeakerIdentity): Promise<{ message_id: string }> {
    return this.sendMrkdwn(place, formatSlack(message.text, TEXT_LIMIT), message, as);
  }

  /** Send already-converted mrkdwn chunks; buttons go on the last one. */
  async sendMrkdwn(place: ChannelPlace, chunks: string[], message: Omit<OutboundMessage, "text">, as?: SpeakerIdentity): Promise<{ message_id: string }> {
    let last = "";
    for (let index = 0; index < chunks.length; index += 1) {
      const final = index === chunks.length - 1;
      const body = {
        channel: place.chat_id,
        ...(place.thread_id ? { thread_ts: place.thread_id } : {}),
        text: chunks[index],
        ...(final && blocks({ ...message, text: chunks[index]! }) ? { blocks: blocks({ ...message, text: chunks[index]! }) } : {}),
        ...this.speaker(as),
      };
      if (message.visible_to) {
        const userId = message.visible_to.split(":").pop()!;
        const sent = await this.api.call<{ message_ts: string }>("chat.postEphemeral", { ...body, user: userId }).catch(() => null);
        if (sent) {
          last = sent.message_ts;
          continue;
        }
      }
      const sent = await this.api.call<{ ts: string }>("chat.postMessage", body);
      last = sent.ts;
    }
    return { message_id: last };
  }

  async edit(place: ChannelPlace, messageId: string, message: OutboundMessage): Promise<void> {
    await this.editMrkdwn(place, messageId, formatSlack(message.text, TEXT_LIMIT)[0]!, message);
  }

  async editMrkdwn(place: ChannelPlace, messageId: string, text: string, message: Omit<OutboundMessage, "text">): Promise<void> {
    await this.api.call("chat.update", {
      channel: place.chat_id,
      ts: messageId,
      text,
      blocks: blocks({ ...message, text }) ?? [],
    });
  }

  stream(place: ChannelPlace, as?: SpeakerIdentity): ReplyStream {
    return new SlackStream(this, place, as);
  }

  async openThread(chatId: string, title: string, as?: SpeakerIdentity): Promise<ChannelPlace | null> {
    const root = await this.send({ chat_id: chatId, thread_id: null }, { text: `▶ ${title}` }, as);
    return { chat_id: chatId, thread_id: root.message_id };
  }

  async askApproval(place: ChannelPlace, request: { summary: string; data_prefix: string; approver: string | null }, as?: SpeakerIdentity): Promise<{ message_id: string }> {
    return this.send(place, {
      text: request.summary,
      buttons: [[{ label: "Approve", data: `${request.data_prefix}:a`, style: "success" }, { label: "Deny", data: `${request.data_prefix}:d`, style: "danger" }]],
    }, as);
  }

  /** Slack has no deep-link payload: members send `link <token>` to the app instead. */
  linkUrl(): string | null {
    return null;
  }

  async directPlace(externalUserId: string): Promise<ChannelPlace | null> {
    const userId = externalUserId.split(":").pop()!;
    const opened = await this.api.call<{ channel: { id: string } }>("conversations.open", { users: userId }).catch(() => null);
    return opened ? { chat_id: opened.channel.id, thread_id: null } : null;
  }

  async ack(): Promise<void> {
    // Socket Mode envelopes are acknowledged on receipt.
  }

  async download(file: ChannelFile): Promise<Uint8Array | null> {
    if (!file.ref.startsWith("https://")) return null;
    const response = await this.api.fetchPrivate(file.ref);
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  }
}

class SlackStream implements ReplyStream {
  readonly id = `s${Math.random().toString(36).slice(2, 10)}`;
  private messageId: string | null = null;
  private text = "";
  private lastAt = 0;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly adapter: SlackAdapter, private readonly place: ChannelPlace, private readonly as?: SpeakerIdentity) {}

  private enqueue(work: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(work).catch(() => {});
    return this.chain;
  }

  private async push(): Promise<void> {
    if (this.closed) return;
    this.lastAt = Date.now();
    const chunks = formatSlack(this.text.trim() || "…", TEXT_LIMIT - 10);
    const text = chunks.length > 1 ? `…\n${chunks.at(-1)!}` : chunks[0]!;
    const stop = { buttons: [[{ label: "Stop", data: `stop:${this.id}`, style: "danger" as const }]] };
    if (!this.messageId) this.messageId = (await this.adapter.sendMrkdwn(this.place, [text], stop, this.as)).message_id;
    else await this.adapter.editMrkdwn(this.place, this.messageId, text, stop);
  }

  async update(text: string): Promise<void> {
    this.text = text;
    const wait = STREAM_THROTTLE_MS - (Date.now() - this.lastAt);
    if (wait <= 0) return this.enqueue(() => this.push());
    if (!this.pending) {
      this.pending = setTimeout(() => {
        this.pending = null;
        void this.enqueue(() => this.push());
      }, wait);
    }
  }

  async finish(message: OutboundMessage): Promise<void> {
    if (this.pending) clearTimeout(this.pending);
    await this.enqueue(async () => {
      this.closed = true;
      const chunks = formatSlack(message.text, TEXT_LIMIT);
      if (this.messageId) {
        const [first, ...rest] = chunks;
        await this.adapter.editMrkdwn(this.place, this.messageId, first!, rest.length ? {} : { buttons: message.buttons ?? [] });
        if (rest.length) await this.adapter.sendMrkdwn(this.place, rest, message, this.as);
      } else {
        await this.adapter.sendMrkdwn(this.place, chunks, message, this.as);
      }
    });
  }

  async cancel(): Promise<void> {
    if (this.pending) clearTimeout(this.pending);
    await this.enqueue(async () => {
      this.closed = true;
      if (this.messageId) await this.adapter.api.call("chat.delete", { channel: this.place.chat_id, ts: this.messageId }).catch(() => {});
    });
  }
}
