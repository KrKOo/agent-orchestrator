import { describe, expect, test } from "bun:test";
import { absoluteLinks, CHUNK_MAX, CONTENT_MAX_BYTES, markdownHtml, sendChunks, splitMessage, toHtml } from "../src/matrix-format";

/** The tags `markdownHtml` may emit, all in Matrix's allowed set; `<hr>`/`<br>` are void. */
const ALLOWED_TAGS = new Set(["p", "br", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "li", "pre", "code", "hr", "table", "thead", "tbody", "tr", "th", "td", "strong", "em", "del", "a"]);
const VOID_TAGS = new Set(["br", "hr"]);
/** Attributes allowed per tag, as whole attribute strings. */
const ATTRS: Record<string, RegExp> = {
  a: /^ href="(?:https?:|mailto:)[^"<>]*"$/,
  ol: /^ start="\d+"$/,
  code: /^ class="language-[A-Za-z0-9_+#.-]+"$/,
};
const TAG_RE = /<(\/?)([a-z0-9]+)([^<>]*)>/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Fails unless every tag and attribute is allowed, tags are balanced, and no `<`/`>` is left outside tags. */
function expectSafe(html: string): void {
  const stack: string[] = [];
  for (const [, close, tag, attrs] of html.matchAll(TAG_RE)) {
    expect(ALLOWED_TAGS.has(tag!)).toBe(true);
    if (attrs) expect(attrs).toMatch(ATTRS[tag!] ?? /^$/);
    expect(attrs ?? "").not.toMatch(/javascript:|\son\w+=/i);
    if (VOID_TAGS.has(tag!)) continue;
    if (close) expect(stack.pop()).toBe(tag);
    else {
      // Anchors cannot nest; clients split or reparent nested ones.
      if (tag === "a") expect(stack).not.toContain("a");
      stack.push(tag!);
    }
  }
  expect(stack).toEqual([]);
  expect(html.replace(TAG_RE, "")).not.toMatch(/[<>]/);
  expect(html).not.toContain("<img");
}

describe("markdownHtml", () => {
  test.each([
    ["a\nb", "<p>a<br>b</p>"],
    ["a  \nb", "<p>a<br>b</p>"],
    ["a\\\nb", "<p>a<br>b</p>"],
    ["*e* **s** ~~d~~", "<p><em>e</em> <strong>s</strong> <del>d</del></p>"],
    ["~/a and ~/b, ~5 min", "<p>~/a and ~/b, ~5 min</p>"],
    ["costs ~**$5** now", "<p>costs ~<strong>$5</strong> now</p>"],
    ["takes ~_5 min_ and a~_b_", "<p>takes ~<em>5 min</em> and a~<em>b</em></p>"],
    ["~*5*, ~__$5__", "<p>~<em>5</em>, ~<strong>$5</strong></p>"],
    ["**5**~ *5*~ _5_~ x", "<p><strong>5</strong>~ <em>5</em>~ <em>5</em>~ x</p>"],
    ["**~5** _~5_ **a~** x", "<p><strong>~5</strong> <em>~5</em> <strong>a~</strong> x</p>"],
    // As Bun parses `~` itself: next to a letter on the other side, these do not close.
    ["**b~**c", "<p>**b~**c</p>"],
    ["`~x~`", "<p><code>~x~</code></p>"],
    ["`a\nb`", "<p><code>a b</code></p>"],
    ["```ts\nconst a = 1;\nconst b = 2;\n```", '<pre><code class="language-ts">const a = 1;&#10;const b = 2;</code></pre>'],
    ["- a\n  ```ts\n  x\n  y\n  ```\n- b", '<ul><li>a<pre><code class="language-ts">x&#10;y</code></pre></li><li>b</li></ul>'],
    ["## h", "<h2>h</h2>"],
    ["Setext\nline\n===", "<h1>Setext<br>line</h1>"],
    ["> q", "<blockquote><p>q</p></blockquote>"],
    ["3. x\n4. y", '<ol start="3"><li>x</li><li>y</li></ol>'],
    ["1. x", "<ol><li>x</li></ol>"],
    ["- a\n  - b", "<ul><li>a<ul><li>b</li></ul></li></ul>"],
    ["- a\n\n  b\n- c", "<ul><li><p>a</p><p>b</p></li><li><p>c</p></li></ul>"],
    ["- [x] done\n- [ ] open", "<ul><li>[x] done</li><li>[ ] open</li></ul>"],
    ["- [x] done\n\n  more", "<ul><li><p>[x] done</p><p>more</p></li></ul>"],
    ["| a | b |\n|:-|-:|\n| 1 | 2 |", "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>"],
    ["---", "<hr>"],
    ["[t](https://x/?a=1&amp;b=2 \"title\")", '<p><a href="https://x/?a=1&amp;b=2">t</a></p>'],
    ["<https://x/y>", '<p><a href="https://x/y">https://x/y</a></p>'],
    ["<a@b.c>", '<p><a href="mailto:a@b.c">a@b.c</a></p>'],
    ["[home](https://x/~me)", '<p><a href="https://x/~me">home</a></p>'],
    ["![a](https://evil/p.png)", '<p><a href="https://evil/p.png">a</a></p>'],
    ["![](https://evil/p.png)", '<p><a href="https://evil/p.png">image</a></p>'],
    ["![a](data:image/png;base64,AAAA)", "<p>a</p>"],
    ["a < b && c", "<p>a &lt; b &amp;&amp; c</p>"],
    ["[![Build](https://img/b.svg)](https://ci/x)", '<p><a href="https://ci/x">Build</a></p>'],
    ["[![](https://img/b.svg)](https://ci/x)", '<p><a href="https://ci/x">image</a></p>'],
    ["[![Build](https://img/b.svg)](javascript:x)", '<p><a href="https://img/b.svg">Build</a></p>'],
    ["![a <https://x>](https://y)", '<p><a href="https://y/">a https://x</a></p>'],
    ["&amp;lt; \\*x\\*", "<p>&amp;lt; *x*</p>"],
    ["1. A (a)\n2. B (b)\n\nReply with !pick <n>", "<ol><li>A (a)</li><li>B (b)</li></ol><p>Reply with !pick &lt;n&gt;</p>"],
    ["takes \\~5 min, \\\\~5", "<p>takes ~5 min, \\~5</p>"],
    ["`\\~5`", "<p><code>\\~5</code></p>"],
    ["```\n\\~5\n```", "<pre><code>\\~5</code></pre>"],
    ["~~a\\~b~~", "<p><del>a~b</del></p>"],
    ["[TODO]: rebase", "<p>[TODO]: rebase</p>"],
    ["[TODO]: rebase\n[DONE]: merge", "<p>[TODO]: rebase<br>[DONE]: merge</p>"],
    ["Status:\n\n[TODO]: rebase\n\nBye", "<p>Status:</p><p>[TODO]: rebase</p><p>Bye</p>"],
    ["- [TODO]: rebase\n\n> [DONE]: merge", "<ul><li>[TODO]: rebase</li></ul><blockquote><p>[DONE]: merge</p></blockquote>"],
    ["```\n[TODO]: rebase\n```", "<pre><code>[TODO]: rebase</code></pre>"],
    ["see [docs]\n\n[docs]: https://x/y", '<p>see <a href="https://x/y">docs</a></p>'],
    ["see [docs]\n\n[docs]: https://x/y\n[TODO]: rebase", '<p>see <a href="https://x/y">docs</a></p><p>[TODO]: rebase</p>'],
    ["see [t][docs]\n\n[TODO]: rebase\n[docs]: https://x/y", '<p>see <a href="https://x/y">t</a></p><p>[TODO]: rebase<br><a href="https://x/y">docs</a>: https://x/y</p>'],
    // A next-line destination is no list marker, but may continue a quote.
    ["[Open items]:\n- [TODO]: rebase\n- [DONE]: merge", "<p>[Open items]:</p><ul><li>[TODO]: rebase</li><li>[DONE]: merge</li></ul>"],
    ["> [a]:\n> b", "<blockquote><p>[a]:<br>b</p></blockquote>"],
    ["[docs]:\nhttps://x/y\n\n[docs]", '<p><a href="https://x/y">docs</a></p>'],
    // Unicode spaces do not separate a destination.
    ["[TODO]:\u00A0rebase", "<p>[TODO]:\u00A0rebase</p>"],
    ["[TODO]: \u3000rebase", "<p>[TODO]: \u3000rebase</p>"],
    ["std::vector<std::string> `v<std::string>`", "<p>std::vector&lt;std::string&gt; <code>v&lt;std::string&gt;</code></p>"],
    ["[std::string](std::string) [t](<foo:bar>)", "<p>std::string t</p>"],
    ["<https://x/y> <a@b.co> <a@b>", '<p><a href="https://x/y">https://x/y</a> <a href="mailto:a@b.co">a@b.co</a> &lt;a@b&gt;</p>'],
    ["![](./shot.png)", "<p>image</p>"],
    ["![shot](./shot.png)", "<p>shot</p>"],
    [
      "| a | b |\n|---|---|\n| `x || y` | either |\n| 1 | 2 | 3 |\n| p \\| q | r | |",
      "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>x || y</code></td><td>either</td></tr><tr><td>1</td><td>2 | 3</td></tr><tr><td>p | q</td><td>r</td></tr></tbody></table>",
    ],
    ["> | a |\n> |---|\n> | 1 | 2 |", "<blockquote><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1 | 2</td></tr></tbody></table></blockquote>"],
    // A body row of dashes is no new delimiter, in a list item too; a table after another block has its own.
    ["| a |\n|---|\n| - | - |\n| 1 | 2 |", "<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>- | -</td></tr><tr><td>1 | 2</td></tr></tbody></table>"],
    [
      "| a | b | c |\n|---|---|---|\n| - | - |\n| 1 | 2 | 3 |",
      "<table><thead><tr><th>a</th><th>b</th><th>c</th></tr></thead><tbody><tr><td>-</td><td>-</td><td></td></tr><tr><td>1</td><td>2</td><td>3</td></tr></tbody></table>",
    ],
    ["- | a |\n  |---|\n  | - | - |\n  | 1 | 2 |", "<ul><li><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>- | -</td></tr><tr><td>1 | 2</td></tr></tbody></table></li></ul>"],
    [
      "| a |\n|---|\n# h\n| x | y |\n|---|---|\n| 1 | 2 |",
      "<table><thead><tr><th>a</th></tr></thead></table><h1>h</h1><table><thead><tr><th>x</th><th>y</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>",
    ],
  ])("%j", (md, html) => {
    expect(markdownHtml(md)).toBe(html);
    expectSafe(markdownHtml(md));
  });

  test.each([
    "<script>alert(1)</script>",
    '<div onclick="x()">hi</div>',
    "<?php echo 1; ?>",
    "a <img src=x onerror=alert(1)> b",
    '<a href="javascript:alert(1)">l</a>',
    "x <!-- c --> <![CDATA[y]]>",
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x](&#106;avascript:alert(1))",
    "[x](java&#x09;script:alert(1))",
    "[x](javascript&colon;alert(1))",
    "[x](java\\script:alert(1))",
    "<java\u0001script:x>",
    "<\u0000javascript:x>",
    "<javascript:x>",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](vbscript:msgbox)",
    "[x](//evil.example/a)",
    "[x](./rel) [y](#frag)",
    '[q](https://a/"onmouseover=alert(1))',
    '[q](<https://a/" onmouseover="alert(1)>)',
    "![a](javascript:x)",
    '```ts" onclick="x\nc\n```',
  ])("hostile %j stays inert", (md) => {
    const html = markdownHtml(md);
    expectSafe(html);
    for (const [, href] of html.matchAll(/href="([^"]*)"/g)) expect(href).toMatch(/^(https?:|mailto:)/);
  });

  test("raw HTML is shown as escaped text", () => {
    expect(markdownHtml("<b>x</b>")).toBe("<p>&lt;b&gt;x&lt;/b&gt;</p>");
    expect(markdownHtml("<div onclick=x>hi</div>")).toBe("<p>&lt;div onclick=x&gt;hi&lt;/div&gt;</p>");
  });

  test("a quote breakout in a link stays percent-encoded inside the attribute", () => {
    expect(markdownHtml('[q](https://a/"onmouseover=x)')).toBe('<p><a href="https://a/%22onmouseover=x">q</a></p>');
  });

  test("an unsafe info string drops the class, not the code", () => {
    expect(markdownHtml('```ts" onclick="x\nc\n```')).toBe("<pre><code>c</code></pre>");
  });

  test("deep container nesting renders as plain text, fast", () => {
    for (const text of [">".repeat(30_000), "- ".repeat(10_000), "1. ".repeat(10_000)]) {
      const started = performance.now();
      expect(markdownHtml(text)).toBe(toHtml(text));
      expect(performance.now() - started).toBeLessThan(100);
    }
    // At the cap it is still Markdown.
    expect(markdownHtml(`${"> ".repeat(16)}x`)).toContain("<blockquote>");
  });

  test("deep nesting inside column-0 fenced code keeps the rest Markdown, still fast", () => {
    for (const deep of [`${">".repeat(17)} q`, ">".repeat(30_000), "- ".repeat(10_000)]) {
      const started = performance.now();
      const html = markdownHtml(`intro **x**\n\`\`\`md\n${deep}\n\`\`\``);
      expect(performance.now() - started).toBeLessThan(100);
      expect(html).toStartWith("<p>intro <strong>x</strong></p><pre><code");
    }
  });

  test.each([
    // Closed, then the deep line is outside it.
    "```\n```\nDEEP",
    // `\r` ends lines for Bun too.
    "```\r```\rDEEP",
    // The indented fence sits in the list item, which `b` ends; the column-0 lines then close and open fences.
    "- a\n  ```\nb\n```\nx\n```\nDEEP\n```",
  ])("deep nesting Bun parses outside fenced code still renders as plain text: %p", (template) => {
    const text = template.replace("DEEP", `${">".repeat(17)} q`);
    expect(markdownHtml(text)).toBe(toHtml(text));
  });

  const URLS = [
    "https://github.com/o/r/blob/main/pkg/__init__.py",
    "https://github.com/o/r/blob/main/src/__tests__/app.test.ts#L10",
    "https://example.com/_next_/x",
    "https://example.com/a*b*c",
    "https://example.com/**/*.ts",
    "https://example.com/~me/__a__/b",
    "https://example.com/~~me~~/b",
    "http://localhost:3000/__a__/b",
    "http://[::1]:3000/__a__/b",
    "https://en.wikipedia.org/wiki/A_(b_c)_d",
    "https://example.com/日本/_a_/b",
    "https://example.com/a?x=1&y=__b__",
    "https://example.com/a_",
  ];
  test.each(URLS)("a bare URL is shown as written: %s", (url) => {
    const shown = url.replaceAll("&", "&amp;");
    for (const [before, after] of [["", ""], ["see ", ", ok"], ["(", ")."], ["“", "”。"], ["snake_case *a* ~5 ", "; b_c"]] as const) {
      expect(markdownHtml(before + url + after)).toBe(`<p>${before.replace("*a*", "<em>a</em>")}${shown}${after}</p>`);
    }
    expect(markdownHtml(`| a | b |\n|---|---|\n|${url}|**c**|`)).toContain(`<td>${shown}</td><td><strong>c</strong></td>`);
  });

  test.each(URLS)("links and code keep the URL: %s", (url) => {
    const shown = url.replaceAll("&", "&amp;");
    // The URL parser percent-encodes what is not ASCII.
    const href = new URL(url).href.replaceAll("&", "&amp;");
    expect(markdownHtml(`<${url}>`)).toBe(`<p><a href="${href}">${shown}</a></p>`);
    expect(markdownHtml(`[_t_](${url})**b**`)).toBe(`<p><a href="${href}"><em>t</em></a><strong>b</strong></p>`);
    expect(markdownHtml(`[${url}](${url})`)).toBe(`<p><a href="${href}">${shown}</a></p>`);
    expect(markdownHtml(`[t]\n\n[t]: ${url}`)).toBe(`<p><a href="${href}">t</a></p>`);
    expect(markdownHtml(`\`${url}\`**b**`)).toBe(`<p><code>${shown}</code><strong>b</strong></p>`);
    expect(markdownHtml(`\`\`\`\n${url}\n\`\`\``)).toBe(`<pre><code>${shown}</code></pre>`);
  });

  test.each([
    ["**https://x.test/__a__/b**", "<strong>https://x.test/__a__/b</strong>"],
    ["_https://x.test/a_b_", "<em>https://x.test/a_b</em>"],
    ["*https://x.test/a*, b", "<em>https://x.test/a</em>, b"],
    ["~~https://x.test/~a~~", "<del>https://x.test/~a</del>"],
    ["**see https://x.test/a_b.** c", "<strong>see https://x.test/a_b.</strong> c"],
    ["**https://x.test/a**(b)", "<strong>https://x.test/a</strong>(b)"],
    ["**https://x.test/a**を", "<strong>https://x.test/a</strong>を"],
    ["https://x.test/k*k*s", "https://x.test/k*k*s"],
  ])("emphasis around a URL still works: %s", (md, html) => {
    expect(markdownHtml(md)).toBe(`<p>${html}</p>`);
  });

  test("text already holding a URL stand-in keeps it", () => {
    expect(markdownHtml("a\uE003 https://x.test/a")).toBe("<p>a\uE003 https://x.test/a</p>");
  });

  test("long marker runs in URLs render fast", () => {
    for (const text of [`https://x.test/${"*".repeat(100_000)}a`, "https://x.test/(".repeat(8000), "https://x.test/_*a".repeat(8000)]) {
      const started = performance.now();
      expect(markdownHtml(text)).toBe(`<p>${text}</p>`);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });

  test("text already holding the tilde sentinel keeps it and parses tildes as Bun does", () => {
    expect(markdownHtml("a\uA8FCb ~~c~~")).toBe("<p>a\uA8FCb <del>c</del></p>");
  });

  const table = (columns: number, rows: string[]): string => [`|${"h|".repeat(columns)}`, `|${"-|".repeat(columns)}`, ...rows].join("\n");

  test("a wide table of many short rows renders as plain text, fast", () => {
    // Bun's column limit; padded to it, these rows would be megabytes of HTML.
    for (const row of ["|x|", "|"]) {
      const text = table(128, Array(2500).fill(row));
      const started = performance.now();
      expect(markdownHtml(text)).toBe(toHtml(text));
      expect(performance.now() - started).toBeLessThan(100);
    }
  });

  test("an ordinary wide table stays a table, short rows included", () => {
    const full = `|${"x|".repeat(30)}`;
    const html = markdownHtml(table(30, [...Array(150).fill(full), ...Array(50).fill("| x |")]));
    expect(html).toStartWith("<table>");
    expect(html.match(/<td>/g)).toHaveLength(200 * 30);
  });
});

describe("Bun.markdown callback contract", () => {
  // `markdownHtml` relies on these callbacks and meta fields; a Bun change to them must fail here first.
  test("every callback gets the meta it relies on", () => {
    const seen: Record<string, unknown> = {};
    const record = new Proxy(
      {},
      {
        get: (_t, name: string) => (children: string, meta?: unknown) => {
          seen[name] ??= meta ?? null;
          return children;
        },
      },
    );
    const doc = [
      "# h",
      "> q",
      "3. o",
      "- [x] t",
      "```ts\nc\n```",
      "---",
      "| a |\n|:-|\n| b |",
      "*e* **s** ~~d~~ `c` [l](https://x \"t\") ![i](https://y)",
    ].join("\n\n");
    (Bun.markdown as unknown as { render(s: string, cb: object, o?: object): string }).render(doc, record, { noHtmlBlocks: true });
    expect(seen).toMatchObject({
      heading: { level: 1 },
      blockquote: null,
      paragraph: null,
      list: { ordered: true, start: 3 },
      listItem: { ordered: true },
      code: { language: "ts" },
      hr: null,
      table: null,
      thead: null,
      tbody: null,
      tr: null,
      th: { align: "left" },
      td: { align: "left" },
      emphasis: null,
      strong: null,
      strikethrough: null,
      codespan: null,
      link: { href: "https://x", title: "t" },
      image: { src: "https://y" },
      text: null,
    });
    const items: unknown[] = [];
    (Bun.markdown as unknown as { render(s: string, cb: object): string }).render("- [x] a\n- [ ] b", {
      listItem: (c: string, m: unknown) => {
        items.push(m);
        return c;
      },
    });
    expect(items).toMatchObject([{ checked: true }, { checked: false }]);
  });

  test("breaks reach the containers as bare newlines", () => {
    const out = (Bun.markdown as unknown as { render(s: string, cb: object): string }).render("a\nb  \nc", {
      text: (c: string) => c,
      paragraph: (c: string) => `[${c}]`,
    });
    expect(out).toBe("[a\nb\nc]");
  });
});

describe("toHtml", () => {
  test("escapes and joins lines; short backtick fences are code", () => {
    expect(toHtml("a <b>\n'c'")).toBe("a &lt;b&gt;<br>&#39;c&#39;");
    expect(toHtml("x\n```ts\n<y>\n```\nz")).toBe("x<pre><code>&lt;y&gt;</code></pre>z");
    expect(toHtml("```\nopen")).toBe("<pre><code>open</code></pre>");
    // Plain text has no containers: a quoted fence is text.
    expect(toHtml("> ```\n> x\n> ```")).toBe("&gt; ```<br>&gt; x<br>&gt; ```");
  });

  test("a fence in CRLF text closes", () => {
    expect(toHtml("x\r\n```ts\r\n<y>\r\n```\r\nz")).toBe("x\r<pre><code>&lt;y&gt;\r</code></pre>z");
  });

  test.each([
    ["a tilde line", "~~~ 漢&-bb", "~~~ 漢&amp;-bb"],
    ["a longer backtick run", "````", "````"],
    ["a backtick line with over 40 characters after the run", `\`\`\`${"a".repeat(41)}`, `\`\`\`${"a".repeat(41)}`],
  ])("%s is text, in toHtml and plain chunks", (_, line, html) => {
    expect(toHtml(`x\n${line}\n<y>`)).toBe(`x<br>${html}<br>&lt;y&gt;`);
    const text = `${line}\n${Array.from({ length: 20 }, (_, i) => `prose line ${i}`).join("\n")}`;
    const chunks = splitMessage(text, 100);
    expect(chunks.length).toBeGreaterThan(1);
    // No closer or reopener was inserted.
    expect(chunks.join("\n")).toBe(text);
  });
});

describe("splitMessage", () => {
  test("a hard split never cuts a surrogate pair", () => {
    const text = `a${"😀".repeat(500)}`;
    const chunks = splitMessage(text, 300);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c).not.toMatch(LONE_SURROGATE);
    expect(chunks.join("")).toBe(text);
  });

  test("a quoted fence ended by a line outside the quote is not reopened before that line", () => {
    const quoted = `> \`\`\`ts\n${Array.from({ length: 3 }, () => `> ${"y".repeat(100)}`).join("\n")}`;
    const chunks = splitMessage(`${quoted}\nplain after the quote`, quoted.length + "\n> ```".length, true);
    expect(chunks).toEqual([`${quoted}\n> \`\`\``, "plain after the quote"]);
  });

  test("an opener cut in pieces opens no fence", () => {
    const text = `\`\`\`${"a".repeat(13_000)}\ncode\n\`\`\``;
    const chunks = splitMessage(text, CHUNK_MAX, true);
    expect(chunks).toHaveLength(2);
    // No closer after the first piece, no reopener before the second.
    expect(chunks.join("")).toBe(text);
  });

  test("plain text adds no closer or reopener to a fence in a container, which toHtml renders as text", () => {
    const text = `> \`\`\`ts\n${"> x\n".repeat(7000)}> \`\`\``;
    const out = sendChunks(text);
    expect(out.length).toBeGreaterThan(1);
    expect(out.map((c) => c.body).join("\n")).toBe(text);
    for (const { html } of out) expect(html).not.toContain("<pre>");
  });

  test("a closed fence in CRLF text is not reopened in later chunks", () => {
    const text = `\`\`\`ts\r\ncode\r\n\`\`\`\r\n${Array.from({ length: 20 }, (_, i) => `prose line ${i}`).join("\r\n")}`;
    const chunks = splitMessage(text, 300);
    expect(chunks.length).toBeGreaterThan(1);
    // No closer or reopener was inserted.
    expect(chunks.join("\n")).toBe(text);
  });

  test("a max below the fence-line reserve still advances", () => {
    expect(splitMessage("😀", 193)).toEqual(["😀"]);
    expect(splitMessage("😀😀", 1)).toEqual(["😀", "😀"]);
    const line = "word ".repeat(100);
    const chunks = splitMessage(line, 150);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(150);
    expect(chunks.join("")).toBe(line);
  });

  const CODE = Array.from({ length: 8 }, (_, i) => `   line ${i}`).join("\n");
  test("an ordered marker other than 1 after paragraph text opens no list for reopened fences", () => {
    const text = `Here is the plan.\n2. Second step\n   \`\`\`ts\n${CODE}\n   \`\`\``;
    const chunks = splitMessage(text, 60, true);
    expect(chunks.length).toBeGreaterThan(2);
    for (const [i, c] of chunks.entries()) {
      const html = markdownHtml(c);
      expect(html).not.toContain("<li>");
      if (i > 0) expect(html).toStartWith('<pre><code class="language-ts">');
    }
  });

  test.each(["1. a\n2. b", "text\n1. b"])("an ordered item that may interrupt a paragraph still holds its fence: %p", (head) => {
    const chunks = splitMessage(`${head}\n   \`\`\`ts\n${CODE}\n   \`\`\``, 60, true);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks.slice(1)) expect(markdownHtml(c)).toContain('<li><pre><code class="language-ts">');
  });

  test.each(["* * *", "- - -"])("a thematic break %p opens no list item for reopened fences", (rule) => {
    const text = `${rule}\n  \`\`\`ts\n${CODE}\n  \`\`\``;
    expect(markdownHtml(text)).toStartWith("<hr><pre>");
    const chunks = splitMessage(text, 60, true);
    expect(chunks.length).toBeGreaterThan(1);
    for (const [i, c] of chunks.entries()) {
      const html = markdownHtml(c);
      expect(html).not.toContain("<li>");
      if (i > 0) expect(html).toStartWith('<pre><code class="language-ts">');
    }
  });

  const LINES = Array.from({ length: 12 }, (_, i) => `line ${i}`);
  test.each([
    ["a tab-indented fence in a list item", `- item\n\t\`\`\`ts\n${LINES.map((l) => `\t${l}`).join("\n")}\n\t\`\`\`\nafter`],
    ["a 3-space-indented fence in a list item", `- item\n   \`\`\`ts\n${LINES.map((l) => `   ${l}`).join("\n")}\n   \`\`\`\nafter`],
    ["a fence behind `>` and a tab", `>\t\`\`\`ts\n${LINES.map((l) => `>\t${l}`).join("\n")}\n>\t\`\`\`\nafter`],
    ["CR-only line endings", `\`\`\`ts\r${LINES.join("\r")}\r\`\`\`\rafter`],
    ["a 21-backtick fence", `${"`".repeat(21)}\n${LINES.join("\n")}\n${"`".repeat(21)}\nafter`],
    ["a 21-tilde fence", `${"~".repeat(21)}\n${LINES.join("\n")}\n${"~".repeat(21)}\nafter`],
  ])("%s is closed and reopened across chunks", (_, text) => {
    const chunks = splitMessage(text, 60, true);
    expect(chunks.length).toBeGreaterThan(1);
    const htmls = chunks.map((c) => markdownHtml(c));
    // Every code line stays code, none is lost or doubled, and no fence line shows as text.
    const code = htmls.flatMap((h) => [...h.matchAll(/<code[^>]*>([^<]*)<\/code>/g)].flatMap((m) => m[1]!.split("&#10;")));
    expect(code).toEqual(LINES);
    for (const h of htmls) expect(h).not.toMatch(/[`~]{3}/);
    expect(htmls.at(-1)).toEndWith("<p>after</p>");
    // Line endings are kept as written.
    if (!text.includes("\n")) for (const c of chunks) expect(c).not.toContain("\n");
  });

  test.each(["   ", "\t"])("a hard-split code line in a list fence indented by %j keeps its leading whitespace", (indent) => {
    const code = `${" ".repeat(8)}${"v".repeat(40)}`;
    const chunks = splitMessage(`- item\n${indent}\`\`\`ts\n${indent}${code}\n${indent}\`\`\``, 40, true);
    expect(chunks.length).toBeGreaterThan(2);
    const htmls = chunks.map((c) => markdownHtml(c));
    // Each piece stays code in the list item, verbatim: joined, the pieces give back the line.
    for (const h of htmls.slice(1)) expect(h).toMatch(/^<ul><li><pre><code class="language-ts">[^<]*<\/code><\/pre><\/li><\/ul>$/);
    expect(htmls.flatMap((h) => [...h.matchAll(/<code[^>]*>([^<]*)<\/code>/g)].map((m) => m[1])).join("")).toBe(code);
  });

  test.each(["-", "1."])("a fence 5+ spaces behind a %s marker is indented code, never closed or reopened", (marker) => {
    const pad = " ".repeat(marker.length + 5);
    const text = `${marker}     \`\`\`ts\n${pad}one\n${pad}two\n${pad}three\n${pad}\`\`\``;
    // The premise: CommonMark makes it an indented code block holding the fence text.
    expect(markdownHtml(text)).not.toContain("language-ts");
    const chunks = splitMessage(text, 25, true);
    expect(chunks.length).toBeGreaterThan(1);
    // No closer or reopener was inserted.
    expect(chunks.join("\n")).toBe(text);
  });

  const PIECE = "x".repeat(CHUNK_MAX - 192);
  test.each(["```js", "~~~js", "# heading", "- item", "* item", "1. item", "> quote", "---", "___", "    code", "\tcode", "[a]: https://x.test"])(
    "a hard split at CHUNK_MAX starts no block before %p",
    (suffix) => {
      const text = `${PIECE}${suffix}\n''bb`;
      // The premise: whole, it is one paragraph.
      expect(markdownHtml(text)).toMatch(/^<p>[^<]*<br>[^<]*<\/p>$/);
      for (const markdown of [true, false]) {
        const chunks = splitMessage(text, CHUNK_MAX, markdown);
        expect(chunks).toHaveLength(2);
        expect(chunks.join("")).toBe(text);
        for (const c of chunks) {
          expect(markdownHtml(c)).toMatch(/^<p>[^<]*(?:<br>[^<]*)?<\/p>$/);
          expect(toHtml(c)).not.toContain("<pre>");
        }
        // Not swallowed either (a link reference definition renders nothing).
        expect(markdownHtml(chunks[1]!)).toContain(suffix.slice(-3));
      }
    },
  );

  test("a hard-split code line at CHUNK_MAX does not close its fence in the next chunk", () => {
    const text = `\`\`\`\n${PIECE}\`\`\`\nmore code\n\`\`\``;
    const chunks = splitMessage(text, CHUNK_MAX, true);
    expect(chunks).toHaveLength(2);
    for (const c of chunks) expect(markdownHtml(c)).toMatch(/^<pre><code>[^<]*<\/code><\/pre>$/);
  });

  test("nested bullets keep their nesting in every chunk instead of becoming code", () => {
    const text = Array.from({ length: 12 }, (_, i) => `- a${i}\n    - b${i}\n        - c${i}\n        - d${i}\n    - e${i}`).join("\n");
    /** Each item with the number of lists it is in. */
    const depths = (html: string): string[] => {
      let depth = 0;
      return [...html.matchAll(/<ul>|<\/ul>|[a-e]\d+/g)].flatMap(([m]) => {
        if (m === "<ul>") depth++;
        else if (m === "</ul>") depth--;
        else return [`${m}@${depth}`];
        return [];
      });
    };
    // Every limit cuts at other lines.
    for (let max = 60; max < 140; max++) {
      const chunks = splitMessage(text, max, true);
      expect(chunks.length).toBeGreaterThan(1);
      expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(max);
      const html = chunks.map(markdownHtml);
      expect(html.join("")).not.toContain("<pre>");
      expect(html.flatMap(depths)).toEqual(depths(markdownHtml(text)));
    }
  });

  test("a fence in a nested item stays a fence when the cut falls right before it", () => {
    const text = "- a\n    - some longer item text\n\n      ```ts\n      x\n      ```";
    const chunks = splitMessage(text, 40, true);
    expect(chunks.length).toBeGreaterThan(1);
    const html = chunks.map(markdownHtml).join("");
    expect(html).toContain('<pre><code class="language-ts">x</code></pre>');
    expect(html).not.toContain("```");
  });

  test("a line that is indented code in the whole text stays code at a cut", () => {
    expect(splitMessage("a paragraph\n\n    - code", 22, true)).toEqual(["a paragraph\n", "    - code"]);
  });

  test.each([
    ["indented", "1. first item text\n   continued a while longer\n2. second item\n3. third item\n4. fourth item"],
    ["lazy", "1. first item text\ncontinued a while longer\n2. second item\n3. third item\n4. fourth item"],
    ["quoted", "> 1. first item text\n>    continued a while longer\n> 2. second item\n> 3. third item\n> 4. fourth item"],
    ["one long line", `1. first ${"continued ".repeat(20)}\n2. second item\n3. third item\n4. fourth item`],
  ])("items after a continuation line at a cut stay items (%s)", (_, text) => {
    const words = (s: string) => s.match(/[a-z]+/g)!.join("");
    for (let max = 40; max < 80; max++) {
      const chunks = splitMessage(text, max, true);
      expect(chunks.length).toBeGreaterThan(1);
      expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(max);
      expect(words(chunks.join(""))).toBe(words(text));
      const html = chunks.map(markdownHtml).join("");
      for (const item of ["second", "third", "fourth"]) expect(html).toContain(`<li>${item} item</li>`);
    }
  });

  test("a fence in an item numbered above 1 right below a quote is closed and reopened", () => {
    const code = Array.from({ length: 20 }, (_, i) => `line${i}`);
    const text = `> note\n10. Step\n    \`\`\`ts\n${code.map((l) => `    ${l}`).join("\n")}\n    \`\`\`\nafter`;
    const chunks = splitMessage(text, 80, true);
    expect(chunks.length).toBeGreaterThan(2);
    const html = chunks.map(markdownHtml).join("");
    const shown = [...html.matchAll(/<pre><code class="language-ts">([^<]*)<\/code><\/pre>/g)].flatMap((m) => m[1]!.split("&#10;"));
    expect(shown.filter((l) => l !== "")).toEqual(code);
    expect(html).toEndWith("<p>after</p>");
  });

  test.each(["`", "~"])("a fence run of thousands of %s is not repeated in every chunk", (c) => {
    const run = c.repeat(5990);
    const text = `${run}\n${"x = 1;\n".repeat(15_000)}${run}`;
    const chunks = splitMessage(text, CHUNK_MAX, true);
    expect(chunks.length).toBeLessThanOrEqual(Math.ceil(text.length / CHUNK_MAX) + 1);
    expect(chunks.join("\n")).toBe(text);
  });

  test.each([
    ["nested bullet", "- a\n  - ", "    ", "  - next"],
    ["ordered item", "1. ", "   ", "2. next"],
  ])("a fence below a hard-split %s stays a fence in it", (_, start, indent, next) => {
    const fence = ["```ts", "const x = 1;", "# y", "```"].map((l) => indent + l).join("\n");
    // The words shift the cut, so that some later pieces start with a space.
    for (let shift = 0; shift < 5; shift++) {
      const chunks = splitMessage(`${start}${"a".repeat(shift)}${"word ".repeat(2500)}\n\n${fence}\n${next}`, CHUNK_MAX, true);
      expect(chunks).toHaveLength(2);
      expect(chunks[1]!.length).toBeLessThanOrEqual(CHUNK_MAX);
      expect(chunks.join("").match(/word/g)!.length).toBeGreaterThanOrEqual(2499);
      expect(markdownHtml(chunks[1]!)).toMatch(/<\/p><pre><code class="language-ts">const x = 1;&#10;# y<\/code><\/pre><\/li><li><p>next<\/p><\/li>/);
    }
  });

  test.each([
    ["3 spaces under ordered items", "   - ", "ol"],
    ["3 spaces under ordered items, numbered", "   1. ", "ol"],
    ["3 spaces under ordered items, below a paragraph", "\n   some text\n   - ", "ol"],
    ["2 spaces under bullets", "  - ", "ul"],
    ["3 spaces under bullets", "   - ", "ul"],
    ["2 spaces under bullets, below a paragraph", "\n  some text\n  - ", "ul"],
  ])("nested items indented by %s keep their nesting and numbers at a cut", (_, sub, parent) => {
    const text = Array.from({ length: 6 }, (_, i) => {
      const subs = ["x", "y", "z"].map((s, k) => `${k === 0 ? sub : sub.slice(sub.lastIndexOf("\n") + 1)}${s}${i}`);
      return `${parent === "ol" ? `${i + 1}.` : "-"} t${i}\n${subs.join("\n")}`;
    }).join("\n");
    /** Each named item with its lists and, for the parents (at depth 1), its shown number. */
    const items = (html: string): string[] => {
      const lists: { tag: string; n: number }[] = [];
      return [...html.matchAll(/<(ul|ol)(?: start="(\d+)")?>|<\/(?:ul|ol)>|<li>|[txyz]\d+/g)].flatMap(([m, tag, start]) => {
        if (tag !== undefined) lists.push({ tag, n: Number(start ?? 1) - 1 });
        else if (m.startsWith("</")) lists.pop();
        else if (m === "<li>") lists.at(-1)!.n++;
        else return [`${m} ${lists.map((l) => l.tag).join(">")} ${lists[0]!.n * Number(lists[0]!.tag === "ol")}`];
        return [];
      });
    };
    const whole = items(markdownHtml(text));
    expect(whole).toContain(`y2 ${parent}>${sub.includes("1.") ? "ol" : "ul"} ${parent === "ol" ? 3 : 0}`);
    for (let max = 40; max < 140; max++) {
      const chunks = splitMessage(text, max, true);
      expect(chunks.length).toBeGreaterThan(1);
      expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(max);
      expect(chunks.map(markdownHtml).flatMap(items)).toEqual(whole);
    }
  });
});

describe("sendChunks", () => {
  test("long Markdown splits into balanced chunks within both limits", () => {
    const section = (i: number): string =>
      [`## Part ${i}`, "", `Some **bold** and *em* text with \`code\` and a [link](https://x/${i}).`, "", "- one", "- two", "  - nested", "", "> quoted", "", "| a | b |", "|---|---|", "| 1 | 2 |", ""].join("\n");
    const text = Array.from({ length: 400 }, (_, i) => section(i)).join("\n");
    const out = sendChunks(text, true);
    expect(out.length).toBeGreaterThan(2);
    for (const { body, html } of out) {
      expect(body.length).toBeLessThanOrEqual(CHUNK_MAX);
      expect(Buffer.byteLength(JSON.stringify({ body, formatted_body: html }))).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
      expect(html).toContain("<strong>");
      expectSafe(html);
    }
    expect(out.map((c) => c.body).join("\n")).toBe(text);
  });

  test.each([
    ["```ts", "```"],
    ["~~~ts", "~~~"],
    ["````ts", "````"],
  ])("a %s fence cut by a split is closed and reopened", (opener, closer) => {
    // An inner ``` line must not close a longer or tilde fence.
    const code = Array.from({ length: 2000 }, (_, i) => (i === 1000 && closer !== "```" ? "```" : `const x${i} = ${i};`)).join("\n");
    const out = sendChunks(`Here:\n${opener}\n${code}\n${closer}`, true);
    expect(out.length).toBeGreaterThan(1);
    for (const { body, html } of out) {
      expect(html.match(/<pre><code class="language-ts">/g)).toHaveLength(1);
      expect(body.trimEnd().endsWith(closer)).toBe(true);
      expectSafe(html);
    }
    expect(out[1]!.body.startsWith(`${opener}\n`)).toBe(true);
  });

  test.each([
    ["a blockquote", "", "> ```ts", "> x", "> ```", "> ```ts", "<blockquote>"],
    ["a list item", "", "- ```ts", "  x", "  ```", "- ```ts", "<ul><li>"],
    // As indentation the reopened markers would be 4 spaces: an indented code block showing the fence.
    ["a nested list item", "- parent\n", "  - ```ts", "    x", "    ```", "- - ```ts", "<ul><li><ul><li>"],
    // Fences on their own line under an item's text: a closer at column 0 would leave the item and open a new fence.
    ["a list item's text", "- item\n", "  ```ts", "  x", "  ```", "- ```ts", "<ul><li>"],
    ["an ordered item's text", "1. text\n", "   ```ts", "   x", "   ```", "1. ```ts", "<ol><li>"],
    ["a wide ordered item's text", "10. text\n", "    ```ts", "    x", "    ```", "10. ```ts", '<ol start="10"><li>'],
    ["a nested item's text", "- parent\n  - child\n", "    ```ts", "    x", "    ```", "- - ```ts", "<ul><li><ul><li>"],
  ])("a fence in %s cut by a split is closed and reopened inside it", (_, before, opener, line, closer, reopen, container) => {
    const out = sendChunks(`${before}${opener}\n${`${line}\n`.repeat(7000)}${closer}`, true);
    expect(out.length).toBeGreaterThan(2);
    for (const [i, { body, html }] of out.entries()) {
      // All lines stay code: one code block per chunk, holding only `x` lines.
      expect(html).toMatch(/<pre><code class="language-ts">x(?:&#10;x)*<\/code><\/pre>/);
      expect(html.match(/<pre>/g)).toHaveLength(1);
      expect(body.endsWith(`\n${closer}`)).toBe(true);
      if (i > 0) {
        expect(body.startsWith(`${reopen}\n`)).toBe(true);
        expect(html.startsWith(`${container}<pre>`)).toBe(true);
      }
      expectSafe(html);
    }
  });

  test.each([
    ["a blockquote", "> ```ts", "> ", "> ```", "<blockquote>"],
    ["a list item", "- ```ts", "  ", "  ```", "<ul><li>"],
  ])("a code line longer than a chunk stays in %s", (_, opener, prefix, closer, container) => {
    const out = sendChunks(`${opener}\n${prefix}${"y".repeat(13_000)}\n${prefix}z\n${closer}`, true);
    expect(out).toHaveLength(2);
    for (const { body, html } of out) {
      expect(body.length).toBeLessThanOrEqual(CHUNK_MAX);
      expect(body.startsWith(`${opener}\n${prefix}y`)).toBe(true);
      expect(html).toMatch(new RegExp(`^${container}<pre><code class="language-ts">y+(?:&#10;z)?</code></pre>`));
      expect(html.match(/<pre>/g)).toHaveLength(1);
    }
    expect(out[1]!.html).toContain("&#10;z</code>");
  });

  test("a fence with an info string over 40 characters is closed and reopened with it cut", () => {
    const info = `ts ${"a".repeat(50)}`;
    const out = sendChunks(`\`\`\`${info}\n${"x\n".repeat(7000)}\`\`\``, true);
    expect(out.length).toBeGreaterThan(1);
    for (const { body, html } of out) {
      expect(html).toMatch(/^<pre><code class="language-ts">x(?:&#10;x)*<\/code><\/pre>$/);
      expect(body.endsWith("\n```")).toBe(true);
    }
    expect(out[1]!.body.startsWith(`\`\`\`${info.slice(0, 40)}\nx`)).toBe(true);
  });

  test.each([true, false])("every chunk stays within the byte limit, even for multi-byte or escape-heavy text (markdown %p)", (markdown) => {
    for (const text of [`a${"😀".repeat(30_000)}`, "漢".repeat(30_000), "'".repeat(30_000), '"<>&'.repeat(8_000), ">".repeat(30_000)]) {
      const out = sendChunks(text, markdown);
      for (const { body, html } of out) {
        expect(Buffer.byteLength(JSON.stringify({ body, formatted_body: html }))).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
        expect(body).not.toMatch(LONE_SURROGATE);
      }
      // One long line: the chunks are its pieces, with nothing added in between.
      expect(out.map((c) => c.body).join("")).toBe(text);
    }
  });

  const LIST_FENCE = `- item\n  \`\`\`md\n${"  x\n".repeat(7000)}  \`\`\``;
  test.each([
    ["a line nested too deep for Markdown", `${LIST_FENCE}\n${"> ".repeat(17)}deep`, CONTENT_MAX_BYTES],
    ["a Markdown chunk over the byte limit at the smallest chunk size", LIST_FENCE, 1000],
  ])("a long reply with %s is plain text in every chunk", (_, text, maxBytes) => {
    // The premise: the whole reply renders as plain text.
    if (maxBytes === CONTENT_MAX_BYTES) expect(markdownHtml(text)).toBe(toHtml(text));
    const out = sendChunks(text, true, maxBytes);
    expect(out.length).toBeGreaterThan(1);
    for (const { body, html } of out) {
      expect(html).toBe(toHtml(body));
      // No Markdown fence line was inserted, which plain text would show (`- ```md`).
      expect(html).not.toContain("```");
    }
  });

  test("a long reply with padded-out tables is plain text in every chunk, fast", () => {
    const wide = `|${"h|".repeat(128)}\n|${"-|".repeat(128)}\n${"|x|\n".repeat(2700)}`;
    const started = performance.now();
    const out = sendChunks(`**intro**\n\n${`${wide}\n`.repeat(80)}`, true);
    // Rendered as Markdown, this takes seconds.
    expect(performance.now() - started).toBeLessThan(1000);
    for (const { body, html } of out) expect(html).toBe(toHtml(body));
  });
});

describe("absoluteLinks", () => {
  const cases: [string, string, string][] = [
    ["relative links and definitions", "[a](/runs/1) ![b]( </x y>)\n[c]\n\n[c]: /flows/2", "[a](https://o.test/runs/1) ![b]( <https://o.test/x y>)\n[c]\n\n[c]: https://o.test/flows/2"],
    ["a label with code", "[`x`](/runs/1)", "[`x`](https://o.test/runs/1)"],
    ["other targets", "[a](https://x.test/runs/1) [b](//x.test) [c](#d) /runs/1", "[a](https://x.test/runs/1) [b](//x.test) [c](#d) /runs/1"],
    ["an escaped solidus after the first one, which reads as a protocol-relative address", "[a](/\\/x) [b](/a\\/b)\n\n[c]: /\\/y", "[a](/\\/x) [b](https://o.test/a\\/b)\n\n[c]: /\\/y"],
    ["code, also in a fence left open", "`[a](/b)` [c](/d)\n```md\n[e](/f)\n\n[g](/h)\n```\n[i](/j)\n~~~\n[k](/l)", "`[a](/b)` [c](https://o.test/d)\n```md\n[e](/f)\n\n[g](/h)\n```\n[i](https://o.test/j)\n~~~\n[k](/l)"],
    ["a lone backtick, and a code line that is no fence", "a ` b\n\n[c](/d) `\n```x``` [e](/f)", "a ` b\n\n[c](https://o.test/d) `\n```x``` [e](https://o.test/f)"],
  ];
  cases.push(
    ["indented code, also in a list item", "a\n\n    [x](/y)\n\n- b\n\n      [x](/y)\n\n\t[z](/w)", "a\n\n    [x](/y)\n\n- b\n\n      [x](/y)\n\n\t[z](https://o.test/w)"],
    ["indented text that is no code", "a\n    [x](/y)\n\n1. b\n\n   [x](/y)\n   - c\n\n     [x](/y)\n> [q]: /r", "a\n    [x](https://o.test/y)\n\n1. b\n\n   [x](https://o.test/y)\n   - c\n\n     [x](https://o.test/y)\n> [q]: https://o.test/r"],
    ["a fence in a list item", "- a\n  ```\n  [x](/y)\n  ```\n  [x](/y)", "- a\n  ```\n  [x](/y)\n  ```\n  [x](https://o.test/y)"],
    ["Windows line ends", "[a](/b)\r\n\r\n    [c](/d)\r\n", "[a](https://o.test/b)\r\n\r\n    [c](/d)\r\n"],
  );
  const long = `\`${"y".repeat(5_000)}[a](/b)\``;
  cases.push(
    ["a target on the next line", "[a](\n/b)\n\n> [c](\n> /d)\n\n[e]:\r\n/f", "[a](\nhttps://o.test/b)\n\n> [c](\n> https://o.test/d)\n\n[e]:\r\nhttps://o.test/f"],
    ["a long code span", `${long} [c](/d)`, `${long} [c](https://o.test/d)`],
    ["brackets that make no link", "[x\\](/b)\n\n\\[x](/b) x](/b)", "[x\\](/b)\n\n\\[x](/b) x](/b)"],
    ["escapes", "[a\\]](/b) \\`[c](/d)`", "[a\\]](https://o.test/b) \\`[c](https://o.test/d)`"],
    ["an image in a link", "[![a](/b)](/c)", "[![a](https://o.test/b)](https://o.test/c)"],
    ["backticks in different blocks", "- a ` b\n- [x](/y) ` c\n\n# h `\n[x](/y) `", "- a ` b\n- [x](https://o.test/y) ` c\n\n# h `\n[x](https://o.test/y) `"],
    ["a definition in a list item", "- [q]: /r", "- [q]: https://o.test/r"],
  );
  const O = "https://o.test";
  const head = "| a | b |\n|---|---|\n";
  cases.push(
    ["backticks in different rows of a table", `${head}| \` | [x](/r/1) |\n| \` | [y](/r/2) |`, `${head}| \` | [x](${O}/r/1) |\n| \` | [y](${O}/r/2) |`],
    ["backticks in different cells, in a list and without outer pipes", "- a ` | [b](/c) `\n  --|--\n  ` | [x](/y) `\n\n[z](/w)", `- a \` | [b](${O}/c) \`\n  --|--\n  \` | [x](${O}/y) \`\n\n[z](${O}/w)`],
    ["code in a cell, also with the pipes of a row that is too long", `${head}| \`[x](/y)\` | c |\n| \`[x](/y) || d\` | [e](/f) |`, `${head}| \`[x](/y)\` | c |\n| \`[x](/y) || d\` | [e](${O}/f) |`],
    ["a backtick in front of a table, and one behind it", `t \`\n${head}| [x](/y) \` | c |\n---\n\` [x](/y)`, `t \`\n${head}| [x](${O}/y) \` | c |\n---\n\` [x](${O}/y)`],
    ["a definition in a cell is text", "[q]: /r | b\n--|--\n[q]: /r | [q]: /r", "[q]: /r | b\n--|--\n[q]: /r | [q]: /r"],
    ["indented code right below a table", `${head}| c | d |\n    [x](/y)`, `${head}| c | d |\n    [x](/y)`],
    ["a code span over lines that are no table", "a ` | b\n|---|---|---|\n[x](/y) ` [z](/w)", `a \` | b\n|---|---|---|\n[x](/y) \` [z](${O}/w)`],
    ["a code span below a `>` that is text", "a\n    > | ` | b |\n--|--\n[x](/y) ` | c |", "a\n    > | ` | b |\n--|--\n[x](/y) ` | c |"],
    ["code in a list item with an empty first line", "-\n      [x](/y)\n- a\n*\n      [x](/y)\n\n1.\n       [x](/y)\n> - b\n>   -\n>         [x](/y)", "-\n      [x](/y)\n- a\n*\n      [x](/y)\n\n1.\n       [x](/y)\n> - b\n>   -\n>         [x](/y)"],
    ["a marker with a space that underlines a heading", "a\n- \n    - [x](/y)", "a\n- \n    - [x](/y)"],
    ["text in such an item, and code behind one that stayed empty", "-\n     [x](/y)\n-\n\n    [x](/y)\n\na\n*\n      [x](/y)", `-\n     [x](${O}/y)\n-\n\n    [x](/y)\n\na\n*\n      [x](${O}/y)`],
  );
  for (const [what, text, expected] of cases) test(what, () => expect(absoluteLinks(text, "https://o.test")).toBe(expected));

  test("a table's links work once rendered", () => {
    const html = markdownHtml(absoluteLinks("| a | b |\n|---|---|\n| ` | [x](/r/1) |\n| ` | [y](/r/2) |", "https://o.test"));
    expect(html).toContain('<td><a href="https://o.test/r/1">x</a></td>');
    expect(html).toContain('<td><a href="https://o.test/r/2">y</a></td>');
  });

  test("many lone backticks stay fast", () => {
    const started = performance.now();
    absoluteLinks(Array.from({ length: 6_000 }, (_, i) => "`".repeat((i % 5) + 1)).join("a"), "https://o.test");
    absoluteLinks("`a``".repeat(5_000), "https://o.test");
    absoluteLinks("```\n".repeat(5_000), "https://o.test");
    for (const part of ["[", "](", "- ", "> ", "[a](\n", "\\", "` `` ", "- [", "[a]:\n", "-\n", "|", "a|b\n-|-\n"]) absoluteLinks(part.repeat(10_000), "https://o.test");
    absoluteLinks(`a|b\n-|-\n${"c|".repeat(20_000)}`, "https://o.test");
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
