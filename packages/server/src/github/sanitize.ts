/** Default cap for inline review comments and check annotation messages. */
export const MAX_MESSAGE_CHARS = 2000;

/** Breaks `@user` / `@org/team` mentions so GitHub never notifies anyone. */
const MENTION_BREAK = "@\u200b";

/** `text.slice(0, n)` without leaving a dangling high surrogate. */
export function safeSlice(text: string, n: number): string {
  if (n <= 0) return "";
  if (n >= text.length) return text;
  const code = text.charCodeAt(n - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/**
 * Render untrusted text as an inert fenced code block: mentions are neutralized and the
 * fence is one backtick longer than the longest backtick run inside (minimum 3), so the
 * text can never close the block early.
 */
export function sanitizeForMarkdown(text: string): string {
  const body = text.replaceAll("@", MENTION_BREAK);
  let longest = 0;
  for (const run of body.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${body}\n${fence}`;
}

/**
 * One of Gitea's default closing keywords right before an issue reference: `#1`, `!1`, `owner/name#1` or an issue or
 * pull request URL. Gitea looks at the text without its Markdown markup and inline HTML, so either may surround both.
 *
 * Runs on agent text of any length, so it must stay linear: the markup run is matched atomically (lookahead plus
 * backreference), and the name and URL scans after it are bounded, above what Gitea allows for a name. An HTML tag or
 * comment contains no other `<`, so a scan for its end stops at the next one, and a keyword inside a tag never matches
 * past that tag's `>`. An autolink (`<https://…>`) is no tag.
 */
const CLOSING_KEYWORD_RE =
  /(?<![\p{L}\p{N}])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=(?=(?<markup>(?:<(?:\/?[a-z][a-z\d-]*(?:\s[^<>]*)?\/?|!--[^<>]*--)>|[\s:*_~`"'()[\]<\\])+))\k<markup>(?:(?:[\w.-]{0,100}\/[\w.-]{1,100})?\\?[#!]\d|https?:\/\/\S{1,500}?\/(?:issues|pulls)\/\d))/giu;

/** Breaks closing keywords (`Closes #1`) so a merge closes no issue; the text looks the same and the reference still links. */
export function neutralizeClosingKeywords(text: string): string {
  return text.replace(CLOSING_KEYWORD_RE, "$&\u200b");
}

const CLOSING_KEYWORD = String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+`;
/** A line (maybe a list item) of nothing but closing keywords and bare `#n` references. */
const CLOSING_LINE_RE = new RegExp(
  String.raw`^[ \t]*(?:[-*+][ \t]+)?${CLOSING_KEYWORD}#\d+(?:[ \t]*,[ \t]*(?:${CLOSING_KEYWORD})?#\d+)*[ \t]*\.?[ \t\r]*$`,
  "i",
);

/**
 * Removes the lines that only close bare `#n` issues, for text that goes to another repository, where the numbers mean
 * other issues. `owner/name#n` and every other line stay as they are.
 */
export function stripClosingLines(text: string): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => !CLOSING_LINE_RE.test(line));
  return kept.length === lines.length ? text : kept.join("\n").trimEnd();
}

/** Neutralize mentions, then truncate to at most `max` chars (ending with `…` when cut). */
export function neutralizeMentions(text: string, max = MAX_MESSAGE_CHARS): string {
  const out = text.replaceAll("@", MENTION_BREAK);
  if (out.length <= max) return out;
  return `${safeSlice(out, max - 1)}…`;
}
