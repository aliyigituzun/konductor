/**
 * Chat formatting: agents write Markdown; Telegram wants its HTML subset and Slack
 * wants mrkdwn. One small parser turns Markdown into a tree, and a renderer per
 * platform writes it out. Rendering from a tree means the output is always
 * balanced, even for a half-written reply streamed mid-sentence: an emphasis or
 * inline code that has not closed yet stays literal, and an open code fence is
 * closed at the end of the text.
 */

// ---------------------------------------------------------------------------
// Inline tree
// ---------------------------------------------------------------------------

type Inline =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong" | "em" | "strike"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] };

type Delim = { type: "delim"; char: "*" | "_" | "~"; count: number; canOpen: boolean; canClose: boolean };
type Token = Inline | Delim;

const PUNCTUATION = /[\p{P}\p{S}]/u;
const isSpace = (char: string | undefined): boolean => char === undefined || /\s/u.test(char);
const isPunct = (char: string | undefined): boolean => char !== undefined && PUNCTUATION.test(char);
const isDigit = (char: string | undefined): boolean => char !== undefined && /[0-9]/.test(char);
const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const LINK_SCHEMES = /^(https?:|mailto:|tg:)/i;

function pushText(tokens: Token[], value: string): void {
  const last = tokens.at(-1);
  if (last && last.type === "text") last.value += value;
  else tokens.push({ type: "text", value });
}

/** Where the `]` matching the `[` at `start` is, or -1. */
function closingBracket(source: string, start: number): number {
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "`") {
      const run = source.slice(index).match(/^`+/)![0];
      const end = source.indexOf(run, index + run.length);
      if (end > 0) index = end + run.length - 1;
      continue;
    }
    if (char === "[") depth += 1;
    if (char === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function tokenize(source: string, allowLinks: boolean): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\" && index + 1 < source.length && ESCAPABLE.test(source[index + 1]!)) {
      pushText(tokens, source[index + 1]!);
      index += 2;
      continue;
    }
    if (char === "`") {
      const run = source.slice(index).match(/^`+/)![0];
      let search = index + run.length;
      let end = -1;
      while (search < source.length) {
        const found = source.indexOf(run, search);
        if (found < 0) break;
        // The closing run must be exactly as long as the opening one.
        if (source[found + run.length] !== "`" && source[found - 1] !== "`") {
          end = found;
          break;
        }
        search = found + source.slice(found).match(/^`+/)![0].length;
      }
      if (end < 0) {
        pushText(tokens, run);
        index += run.length;
        continue;
      }
      let value = source.slice(index + run.length, end).replace(/\n/g, " ");
      if (value.length > 2 && value.startsWith(" ") && value.endsWith(" ") && value.trim()) value = value.slice(1, -1);
      tokens.push({ type: "code", value });
      index = end + run.length;
      continue;
    }
    if (allowLinks && (char === "[" || (char === "!" && source[index + 1] === "["))) {
      const open = char === "!" ? index + 1 : index;
      const close = closingBracket(source, open);
      if (close > 0) {
        const target = source.slice(close + 1).match(/^\(\s*<?([^\s<>()]*(?:\([^\s()]*\)[^\s<>()]*)*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/);
        if (target) {
          const children = parseInline(source.slice(open + 1, close), false);
          tokens.push({ type: "link", href: target[1]!, children });
          index = close + 1 + target[0].length;
          continue;
        }
      }
    }
    if (allowLinks && char === "<") {
      const auto = source.slice(index).match(/^<((?:https?|mailto):[^\s<>]+)>/i);
      if (auto) {
        tokens.push({ type: "link", href: auto[1]!, children: [{ type: "text", value: auto[1]!.replace(/^mailto:/i, "") }] });
        index += auto[0].length;
        continue;
      }
    }
    if (char === "*" || char === "_" || char === "~") {
      const run = source.slice(index).match(char === "*" ? /^\*+/ : char === "_" ? /^_+/ : /^~+/)![0];
      const before = source[index - 1];
      const after = source[index + run.length];
      const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
      const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
      let canOpen = left;
      let canClose = right;
      if (char === "_") {
        // snake_case stays literal: an underscore inside a word neither opens nor closes.
        canOpen = left && (!right || isPunct(before));
        canClose = right && (!left || isPunct(after));
        // Bold is written **like this**; a double underscore is a dunder name (__init__).
        if (run.length > 1) {
          canOpen = false;
          canClose = false;
        }
      }
      if (char === "*" && run.length === 1 && isDigit(before) && isDigit(after)) {
        // 2*3*4 is arithmetic, not emphasis.
        canOpen = false;
        canClose = false;
      }
      if (char === "~" && run.length !== 2) {
        canOpen = false;
        canClose = false;
      }
      tokens.push({ type: "delim", char, count: run.length, canOpen, canClose });
      index += run.length;
      continue;
    }
    let end = index + 1;
    while (end < source.length && !"\\`[!<*_~".includes(source[end]!)) end += 1;
    pushText(tokens, source.slice(index, end));
    index = end;
  }
  return tokens;
}

function literal(tokens: Token[]): Inline[] {
  const out: Token[] = [];
  for (const token of tokens) {
    if (token.type === "delim") {
      if (token.count > 0) pushText(out, token.char.repeat(token.count));
    } else if (token.type === "text") {
      pushText(out, token.value);
    } else {
      out.push(token);
    }
  }
  return out as Inline[];
}

/** CommonMark-style delimiter matching, simplified: nearest opener wins. */
function resolveEmphasis(tokens: Token[]): Inline[] {
  for (let closeIndex = 0; closeIndex < tokens.length; closeIndex += 1) {
    const closer = tokens[closeIndex]!;
    if (closer.type !== "delim" || !closer.canClose) continue;
    while (closer.count > 0) {
      let openIndex = -1;
      for (let index = closeIndex - 1; index >= 0; index -= 1) {
        const candidate = tokens[index]!;
        if (candidate.type !== "delim" || candidate.char !== closer.char || !candidate.canOpen || candidate.count === 0) continue;
        if (closer.char === "~" && (candidate.count < 2 || closer.count < 2)) continue;
        openIndex = index;
        break;
      }
      if (openIndex < 0) break;
      const opener = tokens[openIndex] as Delim;
      const use = closer.char === "~" ? 2 : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
      const type = closer.char === "~" ? "strike" : use === 2 ? "strong" : "em";
      const children = literal(tokens.slice(openIndex + 1, closeIndex));
      opener.count -= use;
      closer.count -= use;
      tokens.splice(openIndex + 1, closeIndex - openIndex - 1, { type, children });
      closeIndex = openIndex + 2;
    }
  }
  return literal(tokens);
}

function parseInline(source: string, allowLinks = true): Inline[] {
  return resolveEmphasis(tokenize(source, allowLinks));
}

function plainInline(nodes: Inline[]): string {
  return nodes.map((node) => (node.type === "text" || node.type === "code" ? node.value : plainInline(node.children))).join("");
}

// ---------------------------------------------------------------------------
// Block tree
// ---------------------------------------------------------------------------

type Align = "left" | "right" | "center";
type Block =
  | { type: "paragraph"; text: string }
  | { type: "heading"; text: string }
  | { type: "code"; lang: string | null; text: string }
  | { type: "item"; indent: number; marker: string; text: string }
  | { type: "quote"; children: Block[] }
  | { type: "table"; header: string[]; align: Align[]; rows: string[][] }
  | { type: "rule" }
  | { type: "blank" };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index]!;
    if (char === "\\" && row[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (char === "`") inCode = !inCode;
    if (char === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", text: paragraph.join("\n") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fence = line.match(FENCE);
    if (fence && !(fence[1]!.startsWith("`") && line.slice(line.indexOf(fence[1]!) + fence[1]!.length).includes("`"))) {
      flush();
      const marker = fence[1]!;
      const body: string[] = [];
      index += 1;
      while (index < lines.length) {
        const closing = lines[index]!.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
        if (closing && closing[1]![0] === marker[0] && closing[1]!.length >= marker.length) break;
        body.push(lines[index]!);
        index += 1;
      }
      // An unterminated fence (a reply still streaming) runs to the end and is closed.
      blocks.push({ type: "code", lang: fence[2] ? fence[2] : null, text: body.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flush();
      if (blocks.at(-1)?.type !== "blank") blocks.push({ type: "blank" });
      continue;
    }
    const next = lines[index + 1];
    if (line.includes("|") && next !== undefined && TABLE_DIVIDER.test(next) && next.includes("-")) {
      const header = splitRow(line);
      const divider = splitRow(next);
      if (divider.length === header.length || (header.length > 1 && divider.length >= 1)) {
        flush();
        const align: Align[] = header.map((_, column) => {
          const cell = divider[column] ?? "";
          return cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left";
        });
        const rows: string[][] = [];
        index += 2;
        while (index < lines.length && lines[index]!.includes("|") && lines[index]!.trim()) {
          rows.push(splitRow(lines[index]!));
          index += 1;
        }
        index -= 1;
        blocks.push({ type: "table", header, align, rows });
        continue;
      }
    }
    const heading = line.match(HEADING);
    if (heading) {
      flush();
      blocks.push({ type: "heading", text: heading[2]! });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      blocks.push({ type: "rule" });
      continue;
    }
    const quote = line.match(QUOTE);
    if (quote) {
      flush();
      const inner: string[] = [];
      while (index < lines.length) {
        const match = lines[index]!.match(QUOTE);
        if (!match) break;
        inner.push(match[1]!);
        index += 1;
      }
      index -= 1;
      blocks.push({ type: "quote", children: parseBlocks(inner) });
      continue;
    }
    const item = line.match(ITEM);
    if (item) {
      flush();
      const indent = Math.floor(item[1]!.replace(/\t/g, "    ").length / 2);
      blocks.push({ type: "item", indent, marker: item[2]!, text: item[3]! });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  while (blocks[0]?.type === "blank") blocks.shift();
  while (blocks.at(-1)?.type === "blank") blocks.pop();
  return blocks;
}

function parseMarkdown(markdown: string): Block[] {
  return parseBlocks(markdown.replace(/\r\n?/g, "\n").split("\n"));
}

// ---------------------------------------------------------------------------
// Tables as monospace text
// ---------------------------------------------------------------------------

/** Rough display width: wide East Asian characters and emoji take two cells. */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0x300 && code <= 0x36f)) continue;
    width += (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xff60) || (code >= 0x1f300 && code <= 0x1faff) ? 2 : 1;
  }
  return width;
}

function truncate(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  let out = "";
  for (const char of text) {
    if (displayWidth(out + char) > width - 1) break;
    out += char;
  }
  return `${out}…`;
}

function pad(text: string, width: number, align: Align): string {
  const gap = Math.max(0, width - displayWidth(text));
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") return " ".repeat(Math.floor(gap / 2)) + text + " ".repeat(Math.ceil(gap / 2));
  return text + " ".repeat(gap);
}

/** Phone screens fit about this many monospace characters before wrapping. */
const TABLE_WIDTH = 44;
const CELL_MAX = 24;
const CELL_MIN = 4;

/**
 * An aligned monospace table, sized for a phone: columns are capped and the widest
 * shrink first. A table too wide even then becomes one record per row.
 */
export function layoutTable(table: { header: string[]; align: Align[]; rows: string[][] }): { kind: "grid"; text: string } | { kind: "records"; records: Array<Array<[string, string]>> } {
  const plain = (cell: string) => plainInline(parseInline(cell)).replace(/\s+/g, " ").trim();
  const columns = Math.max(table.header.length, ...table.rows.map((row) => row.length));
  const header = Array.from({ length: columns }, (_, column) => plain(table.header[column] ?? ""));
  const rows = table.rows.map((row) => Array.from({ length: columns }, (_, column) => plain(row[column] ?? "")));
  const widths = header.map((_, column) => Math.min(CELL_MAX, Math.max(1, displayWidth(header[column]!), ...rows.map((row) => displayWidth(row[column]!)))));
  const separators = (columns - 1) * 3;
  const total = () => widths.reduce((sum, width) => sum + width, 0) + separators;
  while (total() > TABLE_WIDTH) {
    const widest = widths.indexOf(Math.max(...widths));
    if (widths[widest]! <= CELL_MIN) break;
    widths[widest] = widths[widest]! - 1;
  }
  if (total() > TABLE_WIDTH) {
    return { kind: "records", records: rows.map((row) => row.map((cell, column): [string, string] => [header[column] || `#${column + 1}`, cell])) };
  }
  const line = (cells: string[], aligns: Align[]) => cells.map((cell, column) => pad(truncate(cell, widths[column]!), widths[column]!, aligns[column] ?? "left")).join(" | ").trimEnd();
  const lines = [
    line(header, header.map(() => "left")),
    widths.map((width) => "-".repeat(width)).join("-+-"),
    ...rows.map((row) => line(row, table.align)),
  ];
  return { kind: "grid", text: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Telegram HTML
// ---------------------------------------------------------------------------

export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (text: string): string => escapeHtml(text).replace(/"/g, "&quot;");

type TelegramContext = { inQuote: boolean; inLink: boolean; open: Set<string> };

function telegramInline(nodes: Inline[], context: TelegramContext): string {
  return nodes.map((node) => {
    switch (node.type) {
      case "text":
        return escapeHtml(node.value);
      case "code":
        // Telegram: code cannot sit inside a link or (to be safe) a blockquote.
        return context.inLink || context.inQuote ? escapeHtml(node.value) : `<code>${escapeHtml(node.value)}</code>`;
      case "link": {
        const text = telegramInline(node.children, { ...context, inLink: true });
        if (context.inLink || !LINK_SCHEMES.test(node.href)) return text;
        if (context.inQuote) {
          const label = plainInline(node.children);
          return label === node.href ? escapeHtml(label) : `${text} (${escapeHtml(node.href)})`;
        }
        return `<a href="${escapeAttribute(node.href)}">${text || escapeHtml(node.href)}</a>`;
      }
      default: {
        const tag = node.type === "strong" ? "b" : node.type === "em" ? "i" : "s";
        if (context.open.has(tag)) return telegramInline(node.children, context);
        const inner = telegramInline(node.children, { ...context, open: new Set([...context.open, tag]) });
        return inner ? `<${tag}>${inner}</${tag}>` : "";
      }
    }
  }).join("");
}

function bullet(marker: string): string {
  return /^\d/.test(marker) ? marker.replace(")", ".") : "•";
}

function telegramBlocks(blocks: Block[], context: TelegramContext): string {
  const out: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "blank":
        out.push("");
        break;
      case "paragraph":
        out.push(telegramInline(parseInline(block.text), context));
        break;
      case "heading": {
        const inner = telegramInline(parseInline(block.text), { ...context, open: new Set([...context.open, "b"]) });
        out.push(inner ? `<b>${inner}</b>` : "");
        break;
      }
      case "item": {
        const text = block.text.replace(/^\[([ xX])\]\s+/, (_, mark: string) => (mark === " " ? "☐ " : "☑ "));
        out.push(`${"   ".repeat(block.indent)}${bullet(block.marker)} ${telegramInline(parseInline(text), context)}`);
        break;
      }
      case "rule":
        out.push("──────────");
        break;
      case "code": {
        const body = escapeHtml(block.text);
        if (context.inQuote) out.push(body);
        else if (block.lang && /^[\w+#.-]{1,32}$/.test(block.lang)) out.push(`<pre><code class="language-${block.lang}">${body}</code></pre>`);
        else out.push(`<pre>${body}</pre>`);
        break;
      }
      case "table": {
        const layout = layoutTable(block);
        if (layout.kind === "grid") out.push(context.inQuote ? escapeHtml(layout.text) : `<pre>${escapeHtml(layout.text)}</pre>`);
        else out.push(layout.records.map((record) => record.map(([key, value]) => `<b>${escapeHtml(key)}:</b> ${escapeHtml(value)}`).join("\n")).join("\n\n"));
        break;
      }
      case "quote": {
        const inner = telegramBlocks(block.children, { ...context, inQuote: true });
        // Blockquotes cannot nest in Telegram; an inner quote flattens into the outer one.
        out.push(context.inQuote || !inner.trim() ? inner : `<blockquote>${inner}</blockquote>`);
        break;
      }
    }
  }
  return out.join("\n");
}

/** Markdown to Telegram's HTML subset (parse_mode "HTML"). Always balanced. */
export function markdownToTelegramHtml(markdown: string): string {
  return telegramBlocks(parseMarkdown(markdown), { inQuote: false, inLink: false, open: new Set() });
}

/** Back to readable plain text: tags dropped, entities decoded. */
export function telegramHtmlToPlain(html: string): string {
  return html
    .replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, (_, href: string, text: string) => (text === href ? text : `${text} (${href})`))
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");
}

type HtmlAtom = { kind: "open"; name: string; raw: string } | { kind: "close"; name: string; raw: string } | { kind: "text"; raw: string };

/** Split HTML text into tags and word-sized text pieces; entities never split. */
function htmlAtoms(html: string, limit: number): HtmlAtom[] {
  const atoms: HtmlAtom[] = [];
  for (const part of html.split(/(<[^>]+>)/)) {
    if (!part) continue;
    const tag = part.match(/^<(\/?)([a-z-]+)/i);
    if (tag) {
      atoms.push({ kind: tag[1] ? "close" : "open", name: tag[2]!.toLowerCase(), raw: part });
      continue;
    }
    for (const word of part.split(/(\n| )/)) {
      if (!word) continue;
      if (word.length <= limit / 4) {
        atoms.push({ kind: "text", raw: word });
        continue;
      }
      // A very long word: split between characters, keeping entities and surrogate pairs whole.
      let piece = "";
      for (const unit of word.match(/&#?[a-z0-9]+;|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/gi) ?? []) {
        if (piece.length + unit.length > limit / 4) {
          atoms.push({ kind: "text", raw: piece });
          piece = "";
        }
        piece += unit;
      }
      if (piece) atoms.push({ kind: "text", raw: piece });
    }
  }
  return atoms;
}

function tidyChunk(chunk: string): string {
  let out = chunk;
  for (let pass = 0; pass < 4; pass += 1) out = out.replace(/<([a-z-]+)(?: [^>]*)?>\s*<\/\1>/gi, "");
  return out.replace(/\s+$/, "");
}

/**
 * Split Telegram HTML into messages of at most `limit` characters. Cuts fall on
 * line breaks where possible, never inside a tag or entity; tags open at a cut are
 * closed and reopened in the next chunk (a long code block continues as <pre>).
 */
export function chunkTelegramHtml(html: string, limit: number): string[] {
  if (html.length <= limit) return html.trim() ? [html] : [];
  const chunks: string[] = [];
  let stack: Array<{ name: string; raw: string }> = [];
  const openers = (tags: typeof stack) => tags.map((tag) => tag.raw).join("");
  const closers = (tags: typeof stack) => [...tags].reverse().map((tag) => `</${tag.name}>`).join("");
  let current = "";
  let start = 0;
  let lastBreak: { at: number; stack: typeof stack } | null = null;
  const emit = (text: string) => {
    const tidy = tidyChunk(text);
    if (tidy.replace(/<[^>]+>/g, "").trim()) chunks.push(tidy);
  };
  for (const atom of htmlAtoms(html, limit)) {
    const after = atom.kind === "open" ? [...stack, { name: atom.name, raw: atom.raw }] : atom.kind === "close" ? stack.slice(0, -1) : stack;
    if (current.length + atom.raw.length + closers(after).length > limit && current.length > start) {
      if (lastBreak && lastBreak.at > limit / 2) {
        emit(current.slice(0, lastBreak.at) + closers(lastBreak.stack));
        const rest = current.slice(lastBreak.at + 1);
        current = openers(lastBreak.stack);
        start = current.length;
        current += rest;
      } else {
        emit(current + closers(stack));
        current = openers(stack);
        start = current.length;
      }
      lastBreak = null;
    }
    // A chunk never starts with the line break it was cut at.
    if (atom.kind === "text" && atom.raw === "\n" && current.length === start && chunks.length) continue;
    if (atom.kind === "text" && atom.raw === "\n" && current.length > start) {
      // Break before the newline; the next chunk starts on the following line.
      lastBreak = { at: current.length, stack: [...stack] };
      current += atom.raw;
      continue;
    }
    if (atom.kind === "text" && current.length === start && /^\s+$/.test(atom.raw) && !stack.some((tag) => tag.name === "pre")) continue;
    current += atom.raw;
    stack = after;
  }
  emit(current);
  return chunks;
}

/** Markdown to ready-to-send Telegram HTML messages. */
export function formatTelegram(markdown: string, limit: number): string[] {
  const chunks = chunkTelegramHtml(markdownToTelegramHtml(markdown), limit);
  return chunks.length ? chunks : [escapeHtml(markdown.trim() || " ")];
}

// ---------------------------------------------------------------------------
// Slack mrkdwn
// ---------------------------------------------------------------------------

const escapeSlack = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function slackInline(nodes: Inline[], open: Set<string> = new Set()): string {
  return nodes.map((node) => {
    switch (node.type) {
      case "text":
        return escapeSlack(node.value);
      case "code":
        return node.value.includes("`") ? escapeSlack(node.value) : `\`${escapeSlack(node.value)}\``;
      case "link": {
        const label = plainInline(node.children).replace(/[|<>]/g, " ").trim();
        if (!LINK_SCHEMES.test(node.href)) return escapeSlack(label);
        const href = node.href.replace(/[|<>]/g, encodeURIComponent);
        return label && label !== node.href.replace(/^mailto:/i, "") ? `<${href}|${escapeSlack(label)}>` : `<${href}>`;
      }
      default: {
        const mark = node.type === "strong" ? "*" : node.type === "em" ? "_" : "~";
        if (open.has(mark)) return slackInline(node.children, open);
        const inner = slackInline(node.children, new Set([...open, mark]));
        return inner.trim() ? `${mark}${inner}${mark}` : inner;
      }
    }
  }).join("");
}

function slackBlocks(blocks: Block[]): string {
  const out: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "blank":
        out.push("");
        break;
      case "paragraph":
        out.push(slackInline(parseInline(block.text)));
        break;
      case "heading":
        out.push(`*${slackInline(parseInline(block.text), new Set(["*"]))}*`);
        break;
      case "item": {
        const text = block.text.replace(/^\[([ xX])\]\s+/, (_, mark: string) => (mark === " " ? "☐ " : "☑ "));
        out.push(`${"    ".repeat(block.indent)}${bullet(block.marker)} ${slackInline(parseInline(text))}`);
        break;
      }
      case "rule":
        out.push("──────────");
        break;
      case "code":
        out.push(`\`\`\`\n${escapeSlack(block.text.replace(/```/g, "ˋˋˋ"))}\n\`\`\``);
        break;
      case "table": {
        const layout = layoutTable(block);
        if (layout.kind === "grid") out.push(`\`\`\`\n${escapeSlack(layout.text)}\n\`\`\``);
        else out.push(layout.records.map((record) => record.map(([key, value]) => `*${escapeSlack(key)}:* ${escapeSlack(value)}`).join("\n")).join("\n\n"));
        break;
      }
      case "quote":
        out.push(slackBlocks(block.children).split("\n").map((line) => `> ${line}`).join("\n"));
        break;
    }
  }
  return out.join("\n");
}

/** Markdown to Slack mrkdwn. */
export function markdownToSlack(markdown: string): string {
  return slackBlocks(parseMarkdown(markdown));
}

/** Split mrkdwn at line breaks; a code block cut in two is closed and reopened. */
export function chunkSlack(text: string, limit: number, chunk: (text: string, limit: number) => string[]): string[] {
  const pieces = chunk(text, limit - 8);
  let inCode = false;
  return pieces.map((piece) => {
    let out = inCode ? `\`\`\`\n${piece}` : piece;
    const fences = (piece.match(/```/g) ?? []).length;
    if (fences % 2 === 1) inCode = !inCode;
    if (inCode) out += "\n```";
    return out;
  });
}
