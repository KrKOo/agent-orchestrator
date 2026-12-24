import { describe, expect, test } from "bun:test";
import { neutralizeClosingKeywords, neutralizeMentions, sanitizeForMarkdown } from "../src/github/sanitize";

/** Split a fenced block into fence + content, asserting nothing inside can close it early. */
function unfence(md: string): { fence: string; content: string } {
  const lines = md.split("\n");
  const fence = lines[0]!;
  expect(fence).toMatch(/^`{3,}$/);
  expect(lines.at(-1)).toBe(fence);
  const inner = lines.slice(1, -1);
  for (const line of inner) {
    const close = /^ {0,3}(`+)\s*$/.exec(line);
    if (close) expect(close[1]!.length).toBeLessThan(fence.length);
  }
  return { fence, content: inner.join("\n") };
}

describe("sanitizeForMarkdown", () => {
  test("neutralizes mentions and uses a minimum 3-backtick fence", () => {
    const md = sanitizeForMarkdown("ping @octocat and @org/team");
    const { fence, content } = unfence(md);
    expect(fence).toBe("```");
    expect(content).toBe("ping @\u200boctocat and @\u200borg/team");
    expect(content).not.toMatch(/@[a-z]/);
  });

  test("survives inner ``` and ```` fences", () => {
    const text = "before\n```\ncode @x\n```\n````js\nmore\n````\nafter `inline`";
    const md = sanitizeForMarkdown(text);
    const { fence, content } = unfence(md);
    expect(fence).toBe("`````");
    expect(content).toBe(text.replaceAll("@", "@\u200b"));
  });

  test("fence is one longer than the longest backtick run", () => {
    expect(unfence(sanitizeForMarkdown("a ``````` b")).fence).toBe("`".repeat(8));
    expect(unfence(sanitizeForMarkdown("``")).fence).toBe("```");
    expect(unfence(sanitizeForMarkdown("")).content).toBe("");
  });
});

describe("neutralizeClosingKeywords", () => {
  test("breaks every default keyword, in any case", () => {
    for (const word of ["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved", "CLOSES", "Fixes"]) {
      expect(neutralizeClosingKeywords(`${word} #4`)).toBe(`${word}\u200b #4`);
    }
  });

  test("breaks them before every form of reference", () => {
    const refs = [" #4", ": #4", " !4", " acme/app#4", ": acme/my.app!4", " https://git.test/acme/app/issues/4", " <https://git.test/sub/acme/app/pulls/4>", " [#4](x)", "** #4", "\n#4", " _acme/app#4_", ` ${"o".repeat(40)}/${"r".repeat(100)}#4`];
    for (const ref of refs) expect(neutralizeClosingKeywords(`a\n(Closes${ref}`)).toBe(`a\n(Closes\u200b${ref}`);
    expect(neutralizeClosingKeywords("Closes #4, fixes #5")).toBe("Closes\u200b #4, fixes\u200b #5");
  });

  test("breaks them when HTML surrounds the keyword or the reference", () => {
    const rests = ["</b> #4", "</b>: <i>#4</i>", " <a href=\"https://x.test/\">#4</a>", "<br/>#4", "<br />\n!4", "<!-- x --> acme/app#4", "</B><span\nclass='a'> <https://git.test/acme/app/issues/4>"];
    for (const rest of rests) expect(neutralizeClosingKeywords(`<b>Closes${rest}`)).toBe(`<b>Closes\u200b${rest}`);
  });

  test("stays fast on long text without references", () => {
    // Quadratic matching took hundreds of milliseconds to seconds at a tenth of this length.
    const length = 800_000;
    const patterns = ["close(https://", "close_", "close a/", "close", "close<b>", "close<b ", "close<!--", "<b close \"\">", "<b "];
    const texts = [
      `close${"_".repeat(length)}`,
      `close ${"a".repeat(length)}`,
      `close${"<b>".repeat(length / 3)}`,
      `close<b ${"close ".repeat(length / 6)}`,
      `close<${"a".repeat(length)}`,
      ...patterns.map((p) => p.repeat(length / p.length)),
    ];
    for (const text of texts) {
      const start = performance.now();
      expect(neutralizeClosingKeywords(text) === text).toBe(true);
      expect(performance.now() - start, text.slice(0, 20)).toBeLessThan(2000);
    }
  });

  test("leaves other text alone", () => {
    for (const text of ["fix: handle empty input (#4)", "prefix #4", "Refs #4", "closes the gap", "Fixes https://example.com/4", "<b>Closes</b> the gap #4", "a < b fixes <b>c</b> #4"]) {
      expect(neutralizeClosingKeywords(text)).toBe(text);
    }
  });
});

describe("neutralizeMentions", () => {
  test("neutralizes without truncating short text", () => {
    expect(neutralizeMentions("hi @bob")).toBe("hi @\u200bbob");
  });

  test("truncates to max chars with an ellipsis", () => {
    const out = neutralizeMentions("x".repeat(5000));
    expect(out.length).toBe(2000);
    expect(out.endsWith("…")).toBe(true);
    const mentions = neutralizeMentions("@".repeat(10), 12);
    expect(mentions.length).toBeLessThanOrEqual(12);
    expect(mentions.endsWith("…")).toBe(true);
  });

  test("never leaves a dangling surrogate", () => {
    const out = neutralizeMentions("😀".repeat(10), 6);
    expect(out.length).toBeLessThanOrEqual(6);
    expect(out).toBe("😀😀…");
  });
});
