import { describe, expect, test } from "bun:test";
import { chunkTelegramHtml, formatTelegram, markdownToSlack, markdownToTelegramHtml, telegramHtmlToPlain } from "./format.js";
import { chunkText } from "./types.js";

const tg = markdownToTelegramHtml;

/** Every tag closes in order, and only Telegram's tags appear. */
function balanced(html: string): boolean {
  const stack: string[] = [];
  for (const match of html.matchAll(/<(\/?)([a-z-]+)[^>]*>/g)) {
    const [, close, name] = match;
    if (!["b", "i", "u", "s", "code", "pre", "a", "blockquote", "tg-spoiler"].includes(name!)) return false;
    if (close) {
      if (stack.pop() !== name) return false;
    } else stack.push(name!);
  }
  // No stray brackets or ampersands outside tags and entities.
  const outside = html.replace(/<[^>]+>/g, "").replace(/&(?:amp|lt|gt|quot|#\d+);/g, "");
  return stack.length === 0 && !/[<>&]/.test(outside);
}

describe("markdown to telegram html", () => {
  test("emphasis, nested emphasis and strike", () => {
    expect(tg("**bold _and italic_** and ~~gone~~")).toBe("<b>bold <i>and italic</i></b> and <s>gone</s>");
    expect(tg("***both***")).toBe("<i><b>both</b></i>");
    expect(tg("*one* and _two_")).toBe("<i>one</i> and <i>two</i>");
  });

  test("underscores in identifiers stay literal", () => {
    expect(tg("rename snake_case_name and call __init__ or _private")).toBe("rename snake_case_name and call __init__ or _private");
    expect(tg("file my_file.py, then _really_ check")).toBe("file my_file.py, then <i>really</i> check");
  });

  test("asterisks in math stay literal", () => {
    expect(tg("2*3*4 = 24, a * b * c, and 5 * 6")).toBe("2*3*4 = 24, a * b * c, and 5 * 6");
    expect(tg("~5 minutes or ~10")).toBe("~5 minutes or ~10");
  });

  test("HTML special characters are escaped everywhere", () => {
    expect(tg("Tom & Jerry <b>x</b> 5 > 3")).toBe("Tom &amp; Jerry &lt;b&gt;x&lt;/b&gt; 5 &gt; 3");
    expect(tg("`a < b && c`")).toBe("<code>a &lt; b &amp;&amp; c</code>");
    expect(tg("[docs](https://x.dev/a?b=1&c=\"2\")")).toBe("<a href=\"https://x.dev/a?b=1&amp;c=&quot;2&quot;\">docs</a>");
  });

  test("headings, lists, quotes, links and code", () => {
    expect(tg("## Status\n- one\n- two\n  - nested\n1. first\n2) second")).toBe("<b>Status</b>\n• one\n• two\n   • nested\n1. first\n2. second");
    expect(tg("> quoted **line**\n> more")).toBe("<blockquote>quoted <b>line</b>\nmore</blockquote>");
    expect(tg("see <https://example.com> and [site](javascript:alert(1))")).toBe("see <a href=\"https://example.com\">https://example.com</a> and site");
    expect(tg("\\*not italic\\* and `**raw**`")).toBe("*not italic* and <code>**raw**</code>");
    expect(tg("```python\nprint('<hi>')\n```\nafter")).toBe("<pre><code class=\"language-python\">print('&lt;hi&gt;')</code></pre>\nafter");
  });

  test("a partial stream never leaves an open tag", () => {
    expect(tg("Here:\n```ts\nconst a = 1;\nif (a) {")).toBe("Here:\n<pre><code class=\"language-ts\">const a = 1;\nif (a) {</code></pre>");
    expect(tg("**unclosed bold and `open code and [link](http")).toBe("**unclosed bold and `open code and [link](http");
    const reply = "# Plan\n**Step 1**: run `make` and _check_ the [log](https://x.dev).\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```sh\necho done\n```";
    for (let end = 0; end <= reply.length; end += 1) expect(balanced(tg(reply.slice(0, end)))).toBe(true);
  });

  test("a table becomes an aligned monospace block", () => {
    const html = tg("| Name | Qty | Price |\n|---|--:|---:|\n| Apple | 3 | $1.20 |\n| **Banana split** | 12 | $0.5 |");
    expect(html).toBe("<pre>Name         | Qty | Price\n-------------+-----+------\nApple        |   3 | $1.20\nBanana split |  12 |  $0.5</pre>");
  });

  test("wide tables are truncated, and very wide ones become records", () => {
    const wide = tg(`| Key | Description |\n|---|---|\n| a | ${"word ".repeat(20)} |`);
    const lines = wide.replace(/<\/?pre>/g, "").split("\n");
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(44);
    expect(wide).toContain("…");
    const columns = Array.from({ length: 12 }, (_, index) => `col${index}`);
    const records = tg(`| ${columns.join(" | ")} |\n|${columns.map(() => "---").join("|")}|\n| ${columns.map((_, index) => `v${index}`).join(" | ")} |`);
    expect(records).toContain("<b>col0:</b> v0\n<b>col1:</b> v1");
  });
});

describe("telegram chunking", () => {
  test("long text splits on lines under the limit with balanced tags", () => {
    const markdown = Array.from({ length: 400 }, (_, index) => `line ${index} with **bold** & <angle>`).join("\n");
    const chunks = formatTelegram(markdown, 4096);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(balanced(chunk)).toBe(true);
    }
    expect(chunks.map(telegramHtmlToPlain).join("\n")).toBe(markdown.replace(/\*\*/g, ""));
  });

  test("a long code block is closed and reopened across chunks", () => {
    const code = Array.from({ length: 200 }, (_, index) => `const value${index} = compute(${index}) < limit;`).join("\n");
    const chunks = chunkTelegramHtml(tg(`\`\`\`ts\n${code}\n\`\`\``), 1000);
    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1000);
      expect(chunk.startsWith("<pre><code class=\"language-ts\">")).toBe(true);
      expect(chunk.endsWith("</code></pre>")).toBe(true);
      expect(balanced(chunk)).toBe(true);
    }
    expect(chunks.map(telegramHtmlToPlain).join("\n")).toBe(code);
  });

  test("one huge word never splits an entity", () => {
    const chunks = chunkTelegramHtml(escapeAll("&".repeat(3000)), 1000);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1000);
      expect(chunk.replace(/&amp;/g, "")).toBe("");
    }
    expect(chunks.join("")).toBe("&amp;".repeat(3000));
  });
});

function escapeAll(text: string): string {
  return tg(text);
}

describe("markdown to slack mrkdwn", () => {
  test("emphasis, code, links and escapes", () => {
    expect(markdownToSlack("**bold _it_** ~~old~~ `x < y` [docs](https://x.dev/a) & snake_case")).toBe("*bold _it_* ~old~ `x &lt; y` <https://x.dev/a|docs> &amp; snake_case");
    expect(markdownToSlack("# Title\n- item\n> quote")).toBe("*Title*\n• item\n> quote");
  });

  test("code blocks and tables become fenced blocks, closed even mid-stream", () => {
    expect(markdownToSlack("```js\nlet a = 1;")).toBe("```\nlet a = 1;\n```");
    expect(markdownToSlack("| a | b |\n|---|---|\n| 1 | 22 |")).toBe("```\na | b\n--+---\n1 | 22\n```");
  });

  test("chunking never leaves a code block open", async () => {
    const { chunkSlack } = await import("./format.js");
    const text = markdownToSlack(`\`\`\`\n${Array.from({ length: 300 }, (_, index) => `row ${index}`).join("\n")}\n\`\`\``);
    const chunks = chunkSlack(text, 500, chunkText);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(500);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
  });
});
