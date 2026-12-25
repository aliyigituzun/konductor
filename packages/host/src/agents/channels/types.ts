import type { ChannelKind } from "@konductor/schema";

/**
 * The chat-platform boundary for persistent agents. Five things cross it: receive a
 * message, send or stream a reply, open a thread, ask for an approval, and link an
 * account. Telegram implements it first and Slack the same calls; nothing above
 * this file knows which platform it talks to.
 */

/** Where a message lives: a chat, and a topic or thread inside it. */
export type ChannelPlace = { chat_id: string; thread_id: string | null };

export type ChannelUser = {
  external_user_id: string;
  username: string | null;
  display_name: string;
};

export type ChannelFile = {
  name: string;
  size: number | null;
  /** Platform reference the adapter can download. */
  ref: string;
};

export type InboundMessage = {
  bot_id: string;
  place: ChannelPlace;
  chat_type: "direct" | "group";
  from: ChannelUser;
  text: string;
  message_id: string;
  /** The bot was @-mentioned, replied to, or addressed with a command. */
  addressed: boolean;
  files: ChannelFile[];
};

export type InboundAction =
  /** A button was pressed. `data` is what the button was sent with. */
  | { kind: "button"; bot_id: string; place: ChannelPlace; from: ChannelUser; data: string; action_id: string; message_id: string | null }
  /** The person pressed stop on a streaming reply. */
  | { kind: "stop"; bot_id: string; place: ChannelPlace; stream_id: string }
  /** Telegram managed bots: someone created a bot through the manager bot. */
  | { kind: "bot_created"; bot_id: string; owner: ChannelUser; created: { external_id: string; username: string | null; name: string } };

export type ChannelHandlers = {
  onMessage(message: InboundMessage): Promise<void>;
  onAction(action: InboundAction): Promise<void>;
};

export type Button = { label: string; data: string; style?: "primary" | "danger" | "success" };

export type OutboundMessage = {
  text: string;
  /** Rows of buttons. */
  buttons?: Button[][];
  /** Show only to this person (Telegram ephemeral messages, Slack ephemeral posts). */
  visible_to?: string | null;
};

/** A reply that grows while the agent works. */
export interface ReplyStream {
  /** Show the text so far. Cheap to call often; adapters throttle. */
  update(text: string): Promise<void>;
  /** Replace the live preview with the final message(s). */
  finish(message: OutboundMessage): Promise<void>;
  /** Drop the preview without a final message. */
  cancel(): Promise<void>;
  /** Matches `InboundAction.stop.stream_id`. */
  readonly id: string;
}

/** How the agent appears: Slack posts as a name and icon; Telegram bots are their own identity. */
export type SpeakerIdentity = { name: string; icon_url: string | null };

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  readonly botId: string;
  /** Begin receiving (long polling, socket, or webhook registration). */
  start(handlers: ChannelHandlers): Promise<void>;
  stop(): Promise<void>;
  send(place: ChannelPlace, message: OutboundMessage, as?: SpeakerIdentity): Promise<{ message_id: string }>;
  /** Edit a sent message (approval buttons resolved, a report updated). */
  edit(place: ChannelPlace, messageId: string, message: OutboundMessage): Promise<void>;
  stream(place: ChannelPlace, as?: SpeakerIdentity): ReplyStream;
  /**
   * A new thread for a session or task run: a Telegram topic in a DM or forum, a
   * Slack thread under a root message. Null when the place cannot hold threads;
   * the caller then keeps using the chat itself.
   */
  openThread(chatId: string, title: string, as?: SpeakerIdentity): Promise<ChannelPlace | null>;
  /** Approve / Deny buttons bound to `data_prefix`, visible only to `approver` where supported. */
  askApproval(place: ChannelPlace, request: { summary: string; data_prefix: string; approver: string | null }, as?: SpeakerIdentity): Promise<{ message_id: string }>;
  /** The link a member opens to connect their chat account with a one-time token. */
  linkUrl(token: string): string | null;
  /** The direct-message place for a person (owner reports for scheduled runs). */
  directPlace(externalUserId: string): Promise<ChannelPlace | null>;
  /** Acknowledge a button press, optionally with a short toast. */
  ack(actionId: string, text?: string): Promise<void>;
  /** Fetch a file a person sent, up to the platform's download limit. */
  download(file: ChannelFile): Promise<Uint8Array | null>;
  /** Commands the platform shows in its menu. */
  setCommands?(commands: Array<{ command: string; description: string }>): Promise<void>;
  /** Webhook delivery: the platform's request for this bot, already authenticated by path. */
  handleWebhook?(request: Request): Promise<Response>;
}

/** Split text at line breaks into chunks no longer than `limit`. */
export function chunkText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  if (rest) chunks.push(rest);
  return chunks;
}
