// Text → Matrix messages (issue #78): chunking, HTML escaping and the Markdown rendering of manager replies. Kept free
// of dependencies (no drizzle/zod imports) so its tests run on a bare Bun.

/** Max characters of one sent message, for readability; `sendChunks` also bounds its bytes. */
export const CHUNK_MAX = 12_000;
/**
 * Max UTF-8 bytes of a sent message's JSON-encoded `body` + `formatted_body`. Homeservers reject events over 64 KiB,
 * and the event envelope (ids, hashes, signatures) needs part of that.
 */
export const CONTENT_MAX_BYTES = 48_000;
/** `sendChunks` stops halving here: a chunk this short is a few KB at most, whatever its characters. */
const CHUNK_MIN = 500;

/** Room `splitMessage` reserves for the run of an inserted fence line, or the longest tracked run in the text if longer. */
const FENCE_RUN_RESERVE = 20;
/**
 * Longest run of a tracked fence; fences with a longer one are plain lines. Every chunk repeats the run in its closer
 * and reopener, so one near `max` would leave room for a single line per chunk and flood the room with messages.
 */
const FENCE_RUN_MAX = 64;
/** Longest info string a reopened fence repeats; a longer one is cut there. */
const FENCE_INFO_MAX = 40;
/**
 * Longest container prefix of a tracked fence, both as written (the markers) and as code lines continue it (quote
 * markers, list indentation); deeper fences are plain lines.
 */
const FENCE_PREFIX_MAX = 32;
/**
 * CommonMark opener: ≤ 3 spaces, 3+ backticks or tildes, an info string of any length (no backtick after a backtick
 * run). Lines split from CRLF text keep their `\r`, which `.` does not match.
 */
const FENCE_OPEN_RE = /^( {0,3})(?:(`{3,})(?!`)([^`]*)|(~{3,})(?!~)(.*))\r?$/;
const FENCE_CLOSE_RE = /^ {0,3}(`+|~+)[ \t]*\r?$/;
/**
 * Plain-text fence line (`toHtml`, plain `splitMessage`): ≤ 3 spaces, three backticks, at most 40 characters after them
 * and no backtick among them. It opens a fence, or closes the open one; tildes and longer runs are text, so a notice
 * line such as `~~~ note` stays visible.
 */
const PLAIN_FENCE_RE = /^ {0,3}```[^`]{0,40}$/;
/** The fence run a line might open, past any indentation and container markers: bounds the run `splitMessage` reserves. */
const FENCE_RUN_RE = /^[ \t>*+\d.)-]*(`{3,}|~{3,})/;
/** Leading characters that may be indentation or container markers, in which a tab advances to the next 4th column. */
const INDENT_RE = /^[ \t>*+\d.)-]*/;
/**
 * One container marker at `lastIndex`: a blockquote `>`, or a list marker (captured) with the spaces after it. 5+ spaces
 * behind a list marker start an indented code block in the item, whose content column is then one space past the marker.
 */
const CONTAINER_RE = / {0,3}(?:(>) ?|([-+*]|\d{1,9}[.)])(?: {1,4}(?! )| ))/y;
const QUOTE_RE = / {0,3}> ?/y;
/**
 * A line start (at `lastIndex`) that opens a Markdown block, or closes a fence: indented code, heading, blockquote, list
 * item, thematic break, fence, HTML block, link reference definition. Conservative: `**bold**` matches too.
 */
const BLOCK_START_RE = /(?: {0,3}\t| {4}| {0,3}(?:[#>[<]|[-+*_](?:[ \t*_-]|\r?$)|\d{1,9}[.)](?:[ \t]|\r?$)|`{3}|~{3}))/y;
/** A thematic break at `lastIndex` (`* * *`, `- - -`, `___`): its markers open no list item. */
const THEMATIC_BREAK_RE = / {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$/y;
/** At `lastIndex`: an ATX heading, which a paragraph does not continue past. */
const HEADING_RE = / {0,3}#{1,6}(?:[ \t]|\r?$)/y;
/** At `lastIndex`: a setext underline, which ends the paragraph above it as a heading. */
const SETEXT_RE = / {0,3}(?:=+|-+)[ \t]*\r?$/y;
/** At `lastIndex`: indented code, unless a paragraph is open (then the line continues it). */
const INDENTED_RE = / {0,3}\t| {4}/y;
/** At `lastIndex`: a non-blank rest. */
const NONBLANK_RE = /\s*\S/y;

/**
 * A list item: its marker (`-`, `10.`), the spaces before it and its content column, both relative to its parent's
 * content column (CommonMark).
 */
interface ListItem {
  marker: string;
  indent: number;
  width: number;
}
/** A container a line or fence sits in: a blockquote or a list item. */
type Container = "quote" | ListItem;

/**
 * `line` with the tabs among its indentation and container markers expanded to spaces at CommonMark's tab stops
 * (columns of 4), so that the space-based matching below reads `-\tx` and `>\t```` as Bun does.
 */
function expandIndent(line: string): string {
  if (!line.includes("\t")) return line;
  const lead = INDENT_RE.exec(line)![0];
  if (!lead.includes("\t")) return line;
  let out = "";
  for (const c of lead) out += c === "\t" ? " ".repeat(4 - (out.length % 4)) : c;
  return out + line.slice(lead.length);
}

/**
 * An open code fence: the containers it sits in, the prefix its code lines continue them with (quote markers, list
 * indentation, the fence's own indent), the lines that reopen it in another chunk (rebuilt container markers) and close
 * it, and its run.
 */
interface Fence {
  containers: Container[];
  prefix: string;
  reopen: string;
  close: string;
  run: string;
}

/**
 * How far `line` stays in `containers`: how many of them, and where its rest starts. A blank rest stays in every list
 * item and what they hold.
 */
function continues(line: string, containers: Container[]): { kept: number; pos: number } {
  const blankFrom = line.trimEnd().length;
  let pos = 0;
  for (const [i, c] of containers.entries()) {
    if (c === "quote") {
      QUOTE_RE.lastIndex = pos;
      const m = QUOTE_RE.exec(line);
      if (m === null) return { kept: i, pos };
      pos += m[0].length;
    } else if (pos >= blankFrom) return { kept: containers.length, pos: line.length };
    else if (line.startsWith(" ".repeat(c.width), pos)) pos += c.width;
    else return { kept: i, pos };
  }
  return { kept: containers.length, pos };
}

/** `line` past the containers' prefix, or null when the line is outside them. */
function containerRest(line: string, containers: Container[]): string | null {
  const { kept, pos } = continues(line, containers);
  return kept < containers.length ? null : line.slice(pos);
}

/**
 * The containers open after `line` (outside a fence), given those open before it, and where its rest starts; `opened`
 * when the line opened one. A line not indented to a list item's content column ends the item, unless it lazily
 * continues its paragraph. `paragraph`: a paragraph was open before the line; while the line stays in its containers,
 * only an ordered item numbered 1 interrupts it (CommonMark).
 */
function openContainers(line: string, open: Container[], paragraph: boolean): { open: Container[]; pos: number; opened: boolean } {
  const { kept, pos: start } = continues(line, open);
  const next = open.slice(0, kept);
  const inside = paragraph && kept === open.length;
  let pos = start;
  // Containers past the longest tracked prefix only hold untracked fences; stopping there bounds the work per line.
  while (pos <= FENCE_PREFIX_MAX) {
    THEMATIC_BREAK_RE.lastIndex = pos;
    if (THEMATIC_BREAK_RE.test(line)) break;
    CONTAINER_RE.lastIndex = pos;
    const m = CONTAINER_RE.exec(line);
    if (m === null) break;
    const marker = m[2];
    if (marker !== undefined && inside && next.length === kept && isOrdered(marker) && Number(marker.slice(0, -1)) !== 1) break;
    next.push(marker === undefined ? "quote" : { marker, indent: m[0].indexOf(marker), width: m[0].length });
    pos += m[0].length;
  }
  const opened = next.length > kept;
  const lazy = paragraph && !inside && !opened && paragraphAfter(line, pos, true) && !FENCE_OPEN_RE.test(line.slice(pos));
  return { open: lazy ? open : next, pos, opened };
}

function isOrdered(marker: string): boolean {
  return marker.endsWith(".") || marker.endsWith(")");
}

/**
 * Whether a paragraph is open after `line` (outside a fence, opening none), whose rest starts at `pos`; `continuing`:
 * one was open before it, in the same container.
 */
function paragraphAfter(line: string, pos: number, continuing: boolean): boolean {
  const at = (re: RegExp): boolean => {
    re.lastIndex = pos;
    return re.test(line);
  };
  if (!at(NONBLANK_RE) || at(HEADING_RE) || at(THEMATIC_BREAK_RE)) return false;
  return continuing ? !at(SETEXT_RE) : !at(INDENTED_RE);
}

/** Whether `line`, placed by `openContainers` in `next`, is indented code; `paragraph`: one was open before the line. */
function isIndentedCode(line: string, next: { pos: number; opened: boolean }, paragraph: boolean): boolean {
  if (paragraph && !next.opened) return false;
  INDENTED_RE.lastIndex = next.pos;
  NONBLANK_RE.lastIndex = next.pos;
  return INDENTED_RE.test(line) && NONBLANK_RE.test(line);
}

/**
 * Markers opening a list item whose content starts `width` columns in: `marker`, with any indentation before it moved
 * behind it. More than 4 spaces behind a marker would start an indented code block, so a wider item becomes nested
 * bullets.
 */
function listMarkers(marker: string, width: number): string {
  const spaces = width - marker.length;
  if (spaces <= 4) return marker + " ".repeat(spaces);
  let out = "";
  let rest = width;
  for (; rest > 5; rest -= 2) out += "- ";
  return `${out}-${" ".repeat(rest - 1)}`;
}

/**
 * Markers reopening `containers` on one line, for a chunk that does not hold the lines that opened them. `gap`: the
 * spaces before a marker the line adds itself.
 */
function reopenMarkers(containers: Container[], gap = 0): string {
  let out = "";
  for (const [i, c] of containers.entries()) {
    if (c === "quote") {
      out += "> ";
      continue;
    }
    // An item's own indentation sits behind its parent's marker; one without a parent item keeps it in front.
    if (i === 0 || containers[i - 1] === "quote") out += " ".repeat(c.indent);
    const child = containers[i + 1];
    const inner = child === undefined ? gap : child === "quote" ? 0 : child.indent;
    out += listMarkers(c.marker, c.width - c.indent + inner);
  }
  return out;
}

/**
 * `line` with the markers of the containers it continues (of `open`) in place of its indentation; `next`: where
 * `openContainers` placed it. Where the line opens an item itself, its marker keeps its column, so that the siblings
 * below stay siblings.
 */
function withMarkers(line: string, open: Container[], next: { open: Container[]; opened: boolean }): string {
  const { kept, pos } = continues(line, open);
  const rest = line.slice(pos);
  const text = rest.replace(/^ +/, "");
  const markers = next.opened ? reopenMarkers(open.slice(0, kept), rest.length - text.length) : reopenMarkers(next.open);
  // Too many markers for one line would turn the whole message into plain text.
  return nestDepth(markers + text) > MARKDOWN_NEST_MAX ? text : markers + text;
}

/**
 * The fence `line` opens at `pos`, inside the containers `open`, or null. Its reopener rebuilds their markers: as
 * indentation alone, a list item's fence would be an indented code block (4+ spaces) or end up outside the list.
 */
function fenceAt(line: string, pos: number, open: Container[]): Fence | null {
  const m = FENCE_OPEN_RE.exec(pos === 0 ? line : line.slice(pos));
  if (!m) return null;
  let prefix = "";
  let markers = "";
  for (const c of open) {
    prefix += c === "quote" ? "> " : " ".repeat(c.width);
    markers += c === "quote" ? "> " : listMarkers(c.marker, c.width);
  }
  const run = m[2] ?? m[4]!;
  if (prefix.length > FENCE_PREFIX_MAX || markers.length > FENCE_PREFIX_MAX || run.length > FENCE_RUN_MAX) return null;
  // Behind a list marker's spaces, the fence's own indent must not add up to 5+ (an indented code block); dropped, it
  // leaves that many extra spaces in the reopened code at most.
  const inner = open.at(-1);
  const indent = inner !== undefined && inner !== "quote" && markers.length - markers.trimEnd().length + m[1]!.length > 4 ? "" : m[1]!;
  // The reopener's markers take the indent into the item's content column (`-  ```` is a 3-wide item); code lines and
  // the closer start there too, which in the original chunk only eats the fence's own indent.
  prefix += indent;
  const fullInfo = m[3] ?? m[5]!;
  let info = fullInfo.slice(0, FENCE_INFO_MAX);
  // A cut info string must not end in half a surrogate pair.
  const last = info.charCodeAt(info.length - 1);
  if (info.length < fullInfo.length && last >= 0xd800 && last <= 0xdbff) info = info.slice(0, -1);
  return { containers: open, prefix, reopen: markers + indent + run + info, close: prefix + run, run };
}

/** Whether `rest` (a line past the fence's containers) closes `fence`: a run of its character, at least as long. */
function closes(rest: string, fence: Fence): boolean {
  const run = FENCE_CLOSE_RE.exec(rest)?.[1];
  return run !== undefined && run[0] === fence.run[0] && run.length >= fence.run.length;
}

/** The fence a plain-text `line` opens, or null: reopened as written, closed with three backticks. */
function plainFence(line: string): Fence | null {
  return PLAIN_FENCE_RE.test(line) ? { containers: [], prefix: "", reopen: line, close: "```", run: "```" } : null;
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
}

/** Plain text → Matrix HTML: escaped, backtick-fenced code as `<pre><code>`, other lines joined with `<br>`. No markdown. */
export function toHtml(text: string): string {
  let html = "";
  let prevText = false;
  let code: string[] | null = null;
  for (const line of text.split("\n")) {
    if (PLAIN_FENCE_RE.test(line)) {
      if (code === null) code = [];
      else {
        html += `<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`;
        code = null;
        prevText = false;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    html += (prevText ? "<br>" : "") + escapeHtml(line);
    prevText = true;
  }
  // An unclosed fence still renders as code.
  if (code !== null) html += `<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`;
  return html;
}

/** `text` with a closing fence added when its fence lines leave one open, so `toHtml` shows what follows as text. */
export function balanceFences(text: string): string {
  const fences = text.split("\n").filter((line) => PLAIN_FENCE_RE.test(line)).length;
  return fences % 2 === 0 ? text : `${text}\n\`\`\``;
}

// ---- Markdown ------------------------------------------------------------------------------------

/**
 * The part of `Bun.markdown.render` used here, as probed on Bun 1.4.4: each callback gets its node's rendered children
 * and a meta object. A node without a callback renders its children only. Typed locally (the tests pin every callback
 * and meta field this relies on), so drift in the bundled declarations cannot hide a runtime change.
 */
interface MarkdownMeta {
  level?: number;
  ordered?: boolean;
  start?: number;
  checked?: boolean;
  language?: string;
  href?: string;
  src?: string;
}
type MarkdownCallback = (children: string, meta?: MarkdownMeta) => string;
interface MarkdownApi {
  render(input: string, callbacks: Record<string, MarkdownCallback>, options?: { noHtmlBlocks?: boolean }): string;
}
const bunMarkdown = Bun.markdown as unknown as MarkdownApi;

/**
 * Container markers (`>`, list bullets, ordered markers) one line may open. Bun's parser takes hundreds of ms on a
 * line of thousands of them; text past this renders as plain text instead.
 */
const MARKDOWN_NEST_MAX = 16;
/**
 * Empty table cells one rendering may hold. Markdown pads short rows to the header's width (up to 128 columns), so
 * 12,000 characters of short rows become megabytes of `<td></td>`; more than this many fill a message by themselves.
 */
const EMPTY_CELLS_MAX = Math.floor(CONTENT_MAX_BYTES / "<td></td>".length);
/** CommonMark line endings, `\r` alone included (Bun splits there too). */
const LINE_END_RE = /\r\n?|\n/;
/**
 * Stands in for single `~` while parsing: Bun strikes `~x~` (so `~/a and ~/b`), and only `~~x~~` is meant. Punctuation
 * like `~` itself (a rare Devanagari sign), since the characters around `**` and `_` decide whether those are emphasis
 * (`~**$5**`). Restored to `~` in every text and URL the callbacks output.
 */
const TILDE = "\uA8FC";
/**
 * Put before the `[` of a link reference definition that must stay visible: the line then starts a paragraph. Also put
 * at the end of an autolink's target, to tell `<a:b>` from `[a:b](a:b)`. A private-use character, dropped from every
 * text and URL the callbacks output, so it is harmless inside code too.
 */
const GUARD = "\uE001";
/** Stands in for a `|` in a table row that must not start a cell (`keepCells`); private-use, restored like `TILDE`. */
const PIPE = "\uE002";
/**
 * A URL in the text, whose `_`, `*` and `~` are its own (`/__init__.py`), not emphasis. It ends where the text around
 * it goes on: at whitespace, quotes, code, a table cell's `|`, a bracket it did not open, or non-ASCII punctuation;
 * also after a `*` before `(` or a non-ASCII letter (`**https://x.test**を`), hardly part of a URL. Also matches link
 * targets and URLs in code, where the stand-ins are harmless. No `i` flag: with it, `\P{ASCII}` matches `k` and `s` too.
 */
const URL_RE =
  /(?:[Hh]ttps?|HTTPS?):\/\/(?:(?<!\*)\([^\s<>"`|()[\]]*\)|\[[^\s<>"`|()[\]]*\]|(?<!\*(?=\P{ASCII}))(?!(?!\p{ASCII})\p{P})[^\s<>"`|()[\]])+/gu;
/** Stand in for `_`, `*` and `~` in URLs (`keepUrls`); private-use, restored like `TILDE`. */
const URL_MARKS: Record<string, string> = { _: "\uE003", "*": "\uE004", "~": "\uE005" };
const URL_MARKS_RE = /[\uE003-\uE005]/g;
/** A table's delimiter row, without container prefix and trailing spaces; its cells need a `|` somewhere. */
const TABLE_DELIMITER_RE = /^(?=.*\|)\|?[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*[ \t]*\|?$/;
/** What is left of a line that opens a list item without content. */
const EMPTY_ITEM_RE = /^( {0,3})([-+*]|\d{1,9}[.)])[ \t]*$/;
/** What may be an autolink. */
const AUTOLINK_RE = /<([^ \t\r\n<>]+)>/g;
/**
 * A line that may start a link reference definition: container markers and indentation, then `[label]:`. Captured ahead,
 * since a line below may hold the next definition: what precedes the destination, and the destination (on the same or
 * the next line, which may continue quotes but not open a list item; a `>` closing it is left out). Only ASCII
 * whitespace ends a destination, as in Bun. Also matches lines in code and in paragraphs.
 */
const DEFINITION_RE =
  /^((?:[ \t]*(?:>|[-+*]|\d{1,9}[.)]))*[ \t]*)(\[(?:[^[\]\\]|\\[^])+\]:)(?=([ \t]*(?:(?:\r\n?|\n)[ \t>]*(?!>|(?:[-+*]|\d{1,9}[.)])(?:[ \t\r\n]|$)))?)(<[^<>\r\n]*(?=>)|[^ \t\r\n<][^ \t\r\n]*))/gm;
const LANGUAGE_RE = /^[A-Za-z0-9_+#.-]{1,40}$/;
/** `\`-escapes of ASCII punctuation and character references, as CommonMark decodes them in link destinations. */
const HREF_DECODE_RE = /\\([!-/:-@[-`{-~])|&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|[A-Za-z][A-Za-z\d]{1,31});/g;
const SCHEME_RE = /^[A-Za-z][A-Za-z\d+.-]*:/;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;
const SAFE_PROTOCOLS: Record<string, true> = { "http:": true, "https:": true, "mailto:": true };
const PLAIN_CALLBACKS: Record<string, MarkdownCallback> = { text: (c) => c, paragraph: (c) => c };

function nestDepth(line: string): number {
  const isSpace = (i: number): boolean => line[i] === " " || line[i] === "\t";
  let depth = 0;
  let i = 0;
  while (depth <= MARKDOWN_NEST_MAX) {
    while (isSpace(i)) i++;
    const c = line[i];
    if (c === ">") {
      depth++;
      i++;
    } else if ((c === "-" || c === "+" || c === "*") && isSpace(i + 1)) {
      depth++;
      i += 2;
    } else {
      let j = i;
      // ASCII digits.
      while (j - i < 9 && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57) j++;
      if (j === i || (line[j] !== "." && line[j] !== ")") || !isSpace(j + 1)) break;
      depth++;
      i = j + 2;
    }
  }
  return depth;
}

/**
 * Whether a line outside fenced code nests deeper than `MARKDOWN_NEST_MAX`. Only code under a fence opened at column 0
 * is skipped: such a line continues no quote or list item, and a fence is never a lazy continuation, so Bun opens a
 * top-level fence there too and reads its code without looking for markers. A fence indented 1-3 spaces may sit in a
 * list item that ends before its closer, which would put this tracking out of step with Bun's; past one, every line is
 * checked.
 */
function tooDeep(text: string): boolean {
  /** The run of the column-0 fence the line is in. */
  let run: string | null = null;
  let tracking = true;
  for (const line of text.split(LINE_END_RE)) {
    if (run !== null) {
      const close = FENCE_CLOSE_RE.exec(line)?.[1];
      if (close !== undefined && close[0] === run[0] && close.length >= run.length) run = null;
      continue;
    }
    const m = tracking ? FENCE_OPEN_RE.exec(line) : null;
    if (m !== null) {
      if (m[1] === "") {
        run = m[2] ?? m[4]!;
        continue;
      }
      tracking = false;
    }
    if (nestDepth(line) > MARKDOWN_NEST_MAX) return true;
  }
  return false;
}

/**
 * The link target as an `href` attribute value, or null unless it is an absolute `http(s)`/`mailto` URL. Bun hands
 * over destinations as written, so escapes and entities are decoded first: `&#106;avascript:` must not pass. The URL
 * parser drops leading control characters and tabs; checking its protocol catches those spellings too.
 */
function safeHref(raw: string): string | null {
  let decoded = raw.replace(HREF_DECODE_RE, (m, punct: string | undefined) => punct ?? bunMarkdown.render(m, PLAIN_CALLBACKS));
  if (!SCHEME_RE.test(decoded) && EMAIL_RE.test(decoded)) decoded = `mailto:${decoded}`;
  let url: URL;
  try {
    url = new URL(decoded);
  } catch {
    return null;
  }
  return SAFE_PROTOCOLS[url.protocol] ? escapeHtml(url.href) : null;
}

/**
 * Markdown → Matrix HTML, for agent-written prose. Every tag comes from the callbacks below, all in Matrix's allowed
 * set; text (raw HTML included) is always escaped; links keep only `http(s)`/`mailto` targets; images become links,
 * since Matrix only shows `mxc://` images and a remote one would be a tracking pixel.
 */
export function markdownHtml(text: string): string {
  return renderMarkdown(text) ?? toHtml(text);
}

/**
 * `markdownHtml`'s Markdown rendering, or null where it falls back to plain HTML: a line nests too deep, tables have
 * more than `EMPTY_CELLS_MAX` empty cells, or Bun throws. Text that renders to nothing is shown as plain HTML.
 */
function renderMarkdown(text: string): string | null {
  if (tooDeep(text)) return null;
  const sentinel = !text.includes(TILDE);
  const guard = !text.includes(GUARD);
  const pipes = !text.includes(PIPE);
  const urls = text.search(URL_MARKS_RE) === -1;
  const restore = (s: string): string => {
    let t = sentinel ? s.replaceAll(TILDE, "~") : s;
    if (pipes) t = t.replaceAll(PIPE, "|");
    if (urls) t = t.replace(URL_MARKS_RE, (c) => "_*~"[c.charCodeAt(0) - 0xe003]!);
    return guard ? t.replaceAll(GUARD, "") : t;
  };
  let src = urls ? keepUrls(text) : text;
  // An escaped `~` is left to the parser: it drops the backslash in text and keeps it in code.
  if (sentinel) {
    src = src.replace(/(?<!\\)(\\*)(~+)/g, (m, escapes: string, run: string) => {
      const escaped = escapes.length % 2;
      return run.length - escaped === 1 ? `${escapes}${escaped ? "~" : ""}${TILDE}` : m;
    });
  }
  if (pipes) src = keepCells(src);
  // An address Bun links but `EMAIL_RE` does not know (`<a@b>`) is no autolink with the guard in it, and stays text.
  if (guard) src = src.replace(AUTOLINK_RE, (m, to: string) => (to.includes(":") || (to.includes("@") && !EMAIL_RE.test(to)) ? `<${to}${GUARD}>` : m));
  // Bun reports soft and hard breaks as a bare "\n" between text outputs (no callback); inline containers turn it into
  // <br>. Code blocks encode their newlines first, so a code block inside a tight list item keeps its lines.
  const br = (s: string): string => s.replaceAll("\n", "<br>");
  const href = (raw: string | undefined): string | null => (raw === undefined ? null : safeHref(restore(raw)));
  const wrap = (tag: string): MarkdownCallback => (c) => `<${tag}>${c}</${tag}>`;
  // Anchors cannot nest, so a link's or image's own anchor keeps only the text of those inside it (an image in a link,
  // an autolink in alt text); text is escaped, so every `<a …>` in the children is a link's or an image's.
  const unlink = (c: string): string => c.replace(/<a href="[^"]*">|<\/a>/g, "");
  let emptyCells = 0;
  const callbacks: Record<string, MarkdownCallback> = {
    text: (c) => escapeHtml(restore(c)),
    paragraph: (c) => `<p>${br(c)}</p>`,
    heading: (c, m) => {
      const level = Number.isInteger(m?.level) ? Math.min(6, Math.max(1, m!.level!)) : 1;
      return `<h${level}>${br(c)}</h${level}>`;
    },
    blockquote: wrap("blockquote"),
    list: (c, m) => {
      if (!m?.ordered) return `<ul>${c}</ul>`;
      const start = m.start;
      return `${start !== undefined && Number.isInteger(start) && start !== 1 ? `<ol start="${start}">` : "<ol>"}${c}</ol>`;
    },
    listItem: (c, m) => {
      const box = m?.checked === true ? "[x] " : m?.checked === false ? "[ ] " : "";
      const body = br(c);
      return `<li>${body.startsWith("<p>") ? `<p>${box}${body.slice(3)}` : box + body}</li>`;
    },
    code: (c, m) => {
      const language = restore(m?.language ?? "");
      const cls = LANGUAGE_RE.test(language) ? ` class="language-${language}"` : "";
      return `<pre><code${cls}>${c.replace(/\n$/, "").replaceAll("\n", "&#10;")}</code></pre>`;
    },
    // Blocks are parsed as paragraphs (`noHtmlBlocks`); kept in case that option stops applying.
    html: (c) => `<p>${br(c.replace(/\n+$/, ""))}</p>`,
    hr: () => "<hr>",
    table: wrap("table"),
    thead: wrap("thead"),
    tbody: wrap("tbody"),
    tr: wrap("tr"),
    // No `align`: Matrix does not allow the attribute.
    th: (c) => `<th>${br(c)}</th>`,
    td: (c) => {
      // Stops the rendering, before the cells are built up into rows and tables.
      if (c === "" && ++emptyCells > EMPTY_CELLS_MAX) throw new Error("too many empty table cells");
      return `<td>${br(c)}</td>`;
    },
    strong: wrap("strong"),
    emphasis: wrap("em"),
    strikethrough: wrap("del"),
    codespan: (c) => `<code>${c.replaceAll("\n", " ")}</code>`,
    // Titles are dropped: Matrix does not allow the attribute.
    link: (c, m) => {
      const h = href(m?.href);
      if (h !== null) return `<a href="${h}">${unlink(c)}</a>`;
      // `std::vector<std::string>`: the brackets are the text's own.
      return guard && m?.href?.endsWith(GUARD) && c === escapeHtml(restore(m.href)) ? `&lt;${c}&gt;` : c;
    },
    image: (c, m) => {
      const h = href(m?.src);
      return h === null ? c || "image" : `<a href="${h}">${unlink(c) || "image"}</a>`;
    },
  };
  try {
    // `noHtmlSpans` stays off: it would also drop `<https://…>` autolinks, and `text` escapes inline HTML anyway.
    const shown = guard ? showDefinitions(src, (raw) => href(raw) !== null) : src;
    return bunMarkdown.render(shown, callbacks, { noHtmlBlocks: true }) || toHtml(text);
  } catch {
    return null;
  }
}

/**
 * `src` with stand-ins for the emphasis markers in its URLs. Those at a URL's end, among the sentence's punctuation,
 * are left to the parser: they may close emphasis around the URL (`**https://…**`), and show as written otherwise.
 */
function keepUrls(src: string): string {
  return src.replace(URL_RE, (url) => {
    let end = url.length;
    while ("*_~?!.,:;'".includes(url[end - 1]!)) end--;
    return url.slice(0, end).replace(/\\.|[*_~]/g, (m) => URL_MARKS[m] ?? m) + url.slice(end);
  });
}

/** Offsets of the `|` between the cells of a table row: not escaped, and not the ones around the row. */
function cellPipes(row: string): number[] {
  const first = /^[ \t>]*/.exec(row)![0].length;
  const last = row.trimEnd().length - 1;
  return [...row.matchAll(/\\.|\|/g)].filter((m) => m[0] === "|" && m.index !== first && m.index !== last).map((m) => m.index);
}

/**
 * `src` with the extra cells of table rows longer than their header joined into the last column, where Markdown drops
 * them. Such a row mostly has a `|` in code (`a || b`), so those stop separating cells first. Works on anything that
 * looks like a table, since `PIPE` is harmless elsewhere.
 */
function keepCells(src: string): string {
  const parts = src.split(/(\r\n?|\n)/);
  const isDelimiter = (line: string | undefined): line is string =>
    line !== undefined && TABLE_DELIMITER_RE.test(line.replace(/^[ \t>]*/, "").trimEnd());
  /** Columns of the table the line may be in, or 0. */
  let columns = 0;
  /** The indentation and quote markers of the table the line is surely in: there, a row of dashes is a body row. */
  let table: string | null = null;
  for (let k = 0; k < parts.length; k += 2) {
    const line = parts[k]!;
    const lead = /^[ \t>]*/.exec(line)![0];
    BLOCK_START_RE.lastIndex = lead.length;
    // More indentation stays in the table; less may leave the list item it is in.
    const inside = table !== null && lead.startsWith(table) && !lead.includes(">", table.length);
    if (!inside || lead.length === line.length || BLOCK_START_RE.test(line)) table = null;
    if (table === null && isDelimiter(line)) {
      const pipes = cellPipes(line).length;
      columns = pipes + 1;
      // Only a header with as many cells makes it a table; the header may follow a list marker on its line.
      const above = parts[k - 2] ?? "";
      const header = above.slice(openContainers(above, [], false).pos);
      if (/\S/.test(header) && cellPipes(header).length === pipes) table = lead;
      continue;
    }
    if (lead.length === line.length) columns = 0;
    if (columns === 0) continue;
    const cells = cellPipes(line).length;
    if (cells < columns) continue;
    // The header of a table right below: it must keep its cells to be one.
    const below = parts[k + 2];
    if (table === null && isDelimiter(below) && cellPipes(below).length === cells) continue;
    let row = line.replace(/(?<!`)(`+)[^`]+\1(?!`)/g, (code) => code.replace(/(?<!\\)\|/g, PIPE));
    const extra = cellPipes(row).slice(columns - 1);
    if (extra.length > 0 && /[^ \t|]/.test(row.slice(extra[0]))) {
      let joined = row.slice(0, extra[0]);
      for (const [i, at] of extra.entries()) joined += PIPE + row.slice(at + 1, extra[i + 1]);
      row = joined;
    }
    parts[k] = row;
  }
  return parts.join("");
}

/**
 * `src` with every link reference definition guarded that no link uses, or whose target is not `safe` (its links render
 * as text): Markdown shows nothing for a definition, so prose such as `[TODO]: rebase` would vanish.
 */
function showDefinitions(src: string, safe: (href: string) => boolean): string {
  const definitions = [...src.matchAll(DEFINITION_RE)];
  if (definitions.length === 0) return src;
  // A first pass tags each destination with its definition's number, which the links using it then report.
  let tagged = "";
  let done = 0;
  for (const [i, m] of definitions.entries()) {
    const end = m.index + m[0].length + m[3]!.length + m[4]!.length;
    // A "destination" that is the next definition's label: tagged, it would break that one.
    if (end > (definitions[i + 1]?.index ?? src.length)) continue;
    tagged += `${src.slice(done, end)}${GUARD}${i}`;
    done = end;
  }
  tagged += src.slice(done);
  const used = new Set<number>();
  const see = (children: string, raw: string | undefined): string => {
    const at = raw?.lastIndexOf(GUARD) ?? -1;
    // An autolink's guard has no number behind it.
    if (at >= 0 && at < raw!.length - 1 && safe(raw!.slice(0, at))) used.add(Number(raw!.slice(at + 1)));
    return children;
  };
  bunMarkdown.render(tagged, { link: (c, m) => see(c, m?.href), image: (c, m) => see(c, m?.src) }, { noHtmlBlocks: true });
  let kept = "";
  let n = 0;
  const guarded = src.replace(DEFINITION_RE, (m, lead: string, label: string, _gap: string, target: string) => {
    if (!used.has(n++)) return `${lead}${GUARD}${label}`;
    kept += `${label} ${target}${target.startsWith("<") ? ">" : ""}\n`;
    return m;
  });
  // A guarded line starts a paragraph, which a used definition right below cannot interrupt: repeated on top, it still
  // defines its links.
  return kept !== "" && used.size < definitions.length ? `${kept}\n${guarded}` : guarded;
}

/**
 * What matters for links in the text of one block: an escape, a run of backticks, what stands in front of the relative
 * target of a link definition or a link (the target may be on the next line, behind the block's quote markers), brackets.
 * A target is relative from one `/` that is followed neither by a `/` nor by an escaped one (`\/`): those read as `//`,
 * a protocol-relative address, which is left as it is.
 */
const LINK_TOKEN_RE =
  /\\[!-/:-@[-`{-~]|(`+)|(^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t][ \t>]*)*\[(?:\\.|[^\]\\\r\n])+\]:[ \t]*(?:(?:\r\n?|\n)[ \t>]*)?<?(?=\/(?!(?:\/|\\\/))))|(\]\([ \t]*(?:(?:\r\n?|\n)[ \t>]*)?<?(?=\/(?!(?:\/|\\\/))))|([[\]])/gm;

/** `absoluteLinks` for the text of one block, which no code span and no link leaves. Code spans keep their text. */
function absoluteTargets(text: string, base: string): string {
  /** Starts of the backtick runs by their length; a span ends at the next run as long as its first one. */
  const runs = new Map<number, number[]>();
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    const starts = runs.get(run.length);
    if (starts) starts.push(index);
    else runs.set(run.length, [index]);
  }
  /** Per length, the runs already passed: each is looked at once, however many are unpaired. */
  const passed = new Map<number, number>();
  let out = "";
  let copied = 0;
  /** Open brackets: `](` without one ends no link. */
  let depth = 0;
  LINK_TOKEN_RE.lastIndex = 0;
  for (let m = LINK_TOKEN_RE.exec(text); m !== null; m = LINK_TOKEN_RE.exec(text)) {
    const [, ticks, definition, link, bracket] = m;
    const end = LINK_TOKEN_RE.lastIndex;
    if (ticks !== undefined) {
      const starts = runs.get(ticks.length) ?? [];
      let i = passed.get(ticks.length) ?? 0;
      while (i < starts.length && starts[i]! < end) i++;
      passed.set(ticks.length, i);
      if (i < starts.length) LINK_TOKEN_RE.lastIndex = starts[i]! + ticks.length;
    } else if (definition !== undefined || (link !== undefined && depth > 0)) {
      out += text.slice(copied, end) + base;
      copied = end;
    }
    if (bracket === "[") depth++;
    else if ((bracket === "]" || link !== undefined) && depth > 0) depth--;
  }
  return out + text.slice(copied);
}

/** `absoluteLinks` for a table row: a code span or link does not leave its cell, and a cell holds no link definition. */
function absoluteCells(row: string, base: string): string {
  let out = "";
  let start = 0;
  for (const at of [...cellPipes(row), row.length]) {
    // Behind the `|`, nothing is at the start of a line, where a definition would be.
    out += absoluteTargets(`|${row.slice(start, at)}`, base).slice(start === 0 ? 1 : 0);
    start = at + 1;
  }
  return out;
}

/**
 * Markdown with the targets of its relative links (`/runs/…`) on `base`, an origin: a chat client has no page they could
 * be relative to. Code blocks, fenced or indented, stay as they are.
 */
export function absoluteLinks(text: string, base: string): string {
  const pipes = !text.includes(PIPE);
  // Lines at even indexes, each followed by its ending. Rows get the cells they are rendered with.
  const parts = (pipes ? keepCells(text) : text).split(/(\r\n?|\n)/);
  let out = "";
  /** The lines of the current paragraph, or a single other line. */
  let prose = "";
  let open: Container[] = [];
  let paragraph = false;
  /** Whether the line before belongs to a table, which is no paragraph: nothing continues it lazily or indented. */
  let table = false;
  /** Whether the line before opened a list item and left it empty: a blank line ends that one. */
  let empty = false;
  /** The line before past its containers, and with its ending: a table's header, when a delimiter row follows. */
  let above = { rest: "", line: "" };
  let fence: Fence | null = null;
  const flush = (): void => {
    out += absoluteTargets(prose, base);
    prose = "";
  };
  for (let k = 0; k < parts.length; k += 2) {
    const line = parts[k]! + (parts[k + 1] ?? "");
    // Without the spaces at its end, which would make a lone marker look like one with content.
    const shape = expandIndent(parts[k]!).trimEnd();
    const rest: string | null = fence === null ? null : containerRest(shape, fence.containers);
    let code: boolean;
    let continued = false;
    if (fence !== null && rest !== null) {
      code = true;
      if (closes(rest, fence)) fence = null;
      paragraph = false;
    } else {
      if (empty && shape.trim() === "") open = open.slice(0, -1);
      const { kept } = continues(shape, open);
      const inside = kept === open.length;
      const next = openContainers(shape, open, paragraph);
      const own = shape.slice(next.pos);
      // In a paragraph, a lone marker is text or underlines a heading.
      const item: RegExpExecArray | null = paragraph && inside && !next.opened ? null : EMPTY_ITEM_RE.exec(own);
      empty = item !== null;
      // `next` may take the marker for text that lazily continues a paragraph further in.
      const parents = next.opened ? next.open : open.slice(0, kept);
      open = item ? [...parents, { marker: item[2]!, indent: item[1]!.length, width: item[1]!.length + item[2]!.length + 1 }] : next.open;
      fence = fenceAt(shape, next.pos, open);
      code = fence !== null || isIndentedCode(shape, next, paragraph);
      const row = own.trimEnd();
      const delimiter =
        paragraph && inside && !next.opened && /^ {0,3}\S/.test(row) && TABLE_DELIMITER_RE.test(row.trimStart()) && cellPipes(row).length === cellPipes(above.rest).length;
      const header = delimiter ? above.line : "";
      // A `>` left here is text, and no quote marker in front of the row.
      above = { rest: own.replace(/^ *>/, "-"), line };
      table = delimiter || (table && inside && !next.opened && !empty && fence === null && paragraphAfter(shape, next.pos, false));
      if (table) {
        prose = prose.slice(0, prose.length - header.length);
        flush();
        out += absoluteCells(header, base) + absoluteCells(line, base);
        paragraph = false;
        continue;
      }
      continued = paragraph && !next.opened && !empty;
      paragraph = fence === null && !empty && paragraphAfter(shape, next.pos, continued);
    }
    if (code || !continued || !paragraph) flush();
    if (code) out += line;
    else prose += line;
  }
  flush();
  return pipes ? out.replaceAll(PIPE, "|") : out;
}

// ---- Chunking ------------------------------------------------------------------------------------

/**
 * Where to cut `line` for a piece starting at `start` and ending by `end`: the last point before which no surrogate pair
 * is split and after which the rest does not start a Markdown block, which a continuation piece, the first line of its
 * chunk, would render as. A window holding no such point (a run of only block markers) is cut at `end` anyway.
 */
function cutPoint(line: string, start: number, end: number): number {
  const splitsPair = (k: number): boolean => {
    const code = line.charCodeAt(k - 1);
    return code >= 0xd800 && code <= 0xdbff;
  };
  for (let k = end; k > start; k--) {
    if (splitsPair(k)) continue;
    BLOCK_START_RE.lastIndex = k;
    if (!BLOCK_START_RE.test(line)) return k;
  }
  return splitsPair(end) && end - 1 > start ? end - 1 : end;
}

/**
 * Splits `text` at line boundaries into chunks of at most `max` characters; a single longer line is hard-split (never
 * inside a surrogate pair, and where its next piece starts no Markdown block when possible). A code fence open at the
 * end of a chunk is closed there and reopened at the start of the next one, so a later chunk's code is never rendered
 * as text: with `markdown`, also inside the same blockquotes and list items; without, only the backtick fences `toHtml`
 * renders as code (`PLAIN_FENCE_RE`). With `markdown`, a line whose list items opened in an earlier chunk gets their
 * markers instead of its indentation (`withMarkers`) where it would turn into indented code, open a nested item or quote
 * outside them, or continue an ordered item as a paragraph outside it, which would swallow the `2.` item below; so do
 * the later pieces of a hard-split line in a list item, without which what is indented below them would leave the item.
 * Lines end where the renderer ends them (with `markdown` at `\r` too, as Bun does; `toHtml` only at `\n`), and chunks
 * keep each line's own ending. A `max` too small for those fence lines (or for a surrogate pair) is exceeded by them,
 * never looped on.
 */
export function splitMessage(text: string, max = CHUNK_MAX, markdown = false): string[] {
  // Lines at even indexes, each followed by its ending.
  const parts = text.split(markdown ? /(\r\n?|\n)/ : /(\n)/);
  let runMax = FENCE_RUN_RESERVE;
  for (let k = 0; k < parts.length; k += 2) runMax = Math.max(runMax, FENCE_RUN_RE.exec(parts[k]!)?.[1]?.length ?? 0);
  // Room for a reopened fence line and the closing fence (prefix, indent, run, info string, line ending), at most half
  // of `max`. At least 2, so a piece always holds a whole code point and the hard split advances.
  const fenceLineMax = FENCE_PREFIX_MAX + 3 + Math.min(runMax, FENCE_RUN_MAX) + FENCE_INFO_MAX;
  const pieceMax = Math.max(2, max - Math.min(2 * (fenceLineMax + 1), Math.floor(max / 2)));
  const chunks: string[] = [];
  /** The chunk being built, and how many lines it holds. */
  let cur = "";
  let lines = 0;
  /** The fence open at the end of `cur`. */
  let fence: Fence | null = null;
  /** Markdown: the containers open at the end of `cur`, outside the fence (the fence's own while one is open). */
  let open: Container[] = [];
  /** Markdown: whether a paragraph is open at the end of `cur`, outside a fence. */
  let paragraph = false;
  /** Markdown: `open` and `paragraph` as `cur` alone gives them, which is how its message renders. */
  let here: { open: Container[]; paragraph: boolean } = { open: [], paragraph: false };
  const add = (line: string, ending: string): void => {
    cur = lines > 0 ? cur + ending + line : line;
    lines++;
  };
  /** Ends the chunk; `ending` joins the inserted closer and reopener. */
  const flush = (reopen: boolean, ending: string): void => {
    if (fence !== null) add(fence.close, ending);
    chunks.push(cur);
    cur = "";
    lines = 0;
    here = { open: [], paragraph: false };
    if (fence !== null && reopen) {
      add(fence.reopen, ending);
      if (markdown) here.open = openContainers(fence.reopen, [], false).open;
    }
  };
  for (let k = 0; k < parts.length; k += 2) {
    const line = parts[k]!;
    const before = parts[k - 1] ?? "\n";
    const after = parts[k + 1] ?? "\n";
    // Structure is read with tabs expanded; chunks keep the line as written.
    const shape = expandIndent(line);
    const rest: string | null = fence !== null ? containerRest(shape, fence.containers) : null;
    // A line outside the open fence's containers ends it: the next chunk must not reopen it before that line.
    const leaves = fence !== null && rest === null;
    let fenceAfter: Fence | null;
    /** Markdown, outside a fence: piece `i` of the line as the current chunk has to hold it. */
    let fit: ((piece: string, i: number) => string) | null = null;
    if (fence !== null && rest !== null) {
      fenceAfter = (markdown ? closes(rest, fence) : PLAIN_FENCE_RE.test(rest)) ? null : fence;
      paragraph = false;
    } else if (markdown) {
      // A fence on its own line belongs to the list items it is indented into, not only to markers on its line.
      const next = openContainers(shape, open, paragraph);
      const outer = open;
      const code = isIndentedCode(shape, next, paragraph);
      fit = (piece, i) => {
        if (i > 0) {
          const inItem = !code && next.open.some((c) => c !== "quote");
          return inItem ? withMarkers(piece, [], { open: next.open, opened: false }) : piece;
        }
        const ordered = next.open.some((c) => c !== "quote" && isOrdered(c.marker));
        const s = expandIndent(piece);
        const alone = openContainers(s, here.open, here.paragraph);
        if (isIndentedCode(s, alone, here.paragraph)) {
          // Backticks that are paragraph text by their indentation would open a fence without it.
          const backticks = fenceAfter === null && FENCE_OPEN_RE.test(s.trimStart());
          return code || backticks ? piece : withMarkers(s, outer, next);
        }
        // An ordered item's text is marked even where it reads the same: as a paragraph outside the item, it would
        // swallow the item's markers in front of a nested item below it.
        const continued = ordered && !here.paragraph && /\S/.test(s.slice(next.pos));
        const outside = alone.open.length < next.open.length && (next.opened || continued);
        return outside ? withMarkers(s, outer, next) : piece;
      };
      open = next.open;
      fenceAfter = fenceAt(shape, next.pos, open);
      paragraph = fenceAfter === null && paragraphAfter(shape, next.pos, paragraph && !next.opened);
    }
    // Plain text: only the fences `toHtml` renders as code; a closer or reopener added for any other would show as text.
    else fenceAfter = plainFence(line);
    // Later pieces of a code line start new chunks right after the reopener: without the fence's container prefix they
    // would leave its blockquotes and list items, and with them the fence.
    const prefix = fence !== null && fenceAfter === fence ? fence.prefix : "";
    const pieces: string[] = [];
    for (let i = 0; i < line.length; ) {
      const head = i > 0 ? prefix : "";
      let end = Math.min(i + Math.max(2, pieceMax - head.length), line.length);
      if (end < line.length) end = cutPoint(line, i, end);
      pieces.push(head + line.slice(i, end));
      i = end;
    }
    if (pieces.length === 0) pieces.push("");
    // An opener cut in pieces opens no fence that a renderer would see across chunks: closing it after its first piece
    // and reopening it with its info string cut would show the rest of that string as code.
    else if (pieces.length > 1 && fenceAfter !== fence) fenceAfter = null;
    for (const [i, piece] of pieces.entries()) {
      // While a fence stays open, every chunk keeps room for its closing line, joined with this line's ending.
      const closing = fenceAfter !== null ? after.length + fenceAfter.close.length : 0;
      let shown = fit !== null ? fit(piece, i) : piece;
      // A later piece of a hard-split line starts a new chunk: joined into this one it would gain a line break.
      if (lines > 0 && (i > 0 || cur.length + before.length + shown.length + closing > max)) {
        flush(i > 0 || !leaves, i > 0 ? after : before);
        if (fit !== null) shown = fit(piece, i);
      }
      add(shown, before);
      if (fit !== null) {
        const s = expandIndent(shown);
        const next = openContainers(s, here.open, here.paragraph);
        here = { open: next.open, paragraph: fenceAfter === null && paragraphAfter(s, next.pos, here.paragraph && !next.opened) };
      } else here.paragraph = false;
      fence = fenceAfter;
    }
  }
  if (lines > 0) chunks.push(cur);
  return chunks;
}

/**
 * `text` as messages to send: `splitMessage` chunks with their HTML (`markdownHtml` with `markdown`, else `toHtml`),
 * each within `maxBytes` (UTF-8, JSON-encoded body plus formatted body). HTML escaping (`'` → `&#39;`), markup and
 * multi-byte characters can blow a chunk up to several times its character count, so a chunk over the limit is split
 * again with half the characters. Markdown or plain is decided for the whole text: where any chunk would fall back to
 * plain HTML (a line nests too deep, tables have too many empty cells, or it is still over the limit at the floor),
 * every chunk is split and rendered as plain text, since a plain chunk would show the fence lines a Markdown split
 * inserts and mix the two in one reply.
 */
export function sendChunks(
  text: string,
  markdown = false,
  maxBytes = CONTENT_MAX_BYTES,
  maxChars = CHUNK_MAX,
): { body: string; html: string }[] {
  return (markdown && !tooDeep(text) ? htmlChunks(text, true, maxBytes, maxChars) : null) ?? htmlChunks(text, false, maxBytes, maxChars)!;
}

/**
 * `sendChunks` in one mode; null when a chunk cannot be sent as Markdown within `maxBytes`. Plain mode never fails: a
 * chunk still over the limit at the floor is sent as it is.
 */
function htmlChunks(text: string, markdown: boolean, maxBytes: number, maxChars: number): { body: string; html: string }[] | null {
  const out: { body: string; html: string }[] = [];
  for (const body of splitMessage(text, maxChars, markdown)) {
    const html = markdown ? renderMarkdown(body) : toHtml(body);
    if (html === null) return null;
    if (Buffer.byteLength(JSON.stringify({ body, formatted_body: html })) <= maxBytes) out.push({ body, html });
    else if (maxChars > CHUNK_MIN) {
      const pieces = htmlChunks(body, markdown, maxBytes, Math.max(CHUNK_MIN, Math.floor(maxChars / 2)));
      if (pieces === null) return null;
      out.push(...pieces);
    } else if (markdown) return null;
    else out.push({ body, html });
  }
  return out;
}

// ---- Structured text -----------------------------------------------------------------------------

/**
 * Bot-written text as data: blocks (paragraphs) of lines of spans. It is rendered to HTML and to a plain `body` of its
 * own, without a Markdown parser in between: text in a span can create no formatting, and the plain fallback shows no
 * escapes or markers. A string is plain text; `href` must be a checked `http(s)` URL, which the plain body shows.
 */
export type Span = string | { bold: string } | { code: string } | { href: string; label: string };
export type Line = Span[];
export type Block = Line[];
export type RichText = Block[];

/** One message ready to send. */
export interface MessageChunk {
  body: string;
  html: string;
}

/** A span is part of one line, whatever it holds. */
const flat = (s: string): string => s.replace(/[\r\n]+/g, " ");

function spanBody(s: Span): string {
  if (typeof s === "string") return flat(s);
  return flat("bold" in s ? s.bold : "code" in s ? s.code : s.href);
}

function spanHtml(s: Span): string {
  if (typeof s === "string") return escapeHtml(flat(s));
  if ("bold" in s) return `<strong>${escapeHtml(flat(s.bold))}</strong>`;
  if ("code" in s) return `<code>${escapeHtml(flat(s.code))}</code>`;
  return `<a href="${escapeHtml(flat(s.href))}">${escapeHtml(flat(s.label))}</a>`;
}

function renderBlock(block: Block): MessageChunk {
  return {
    body: block.map((line) => line.map(spanBody).join("")).join("\n"),
    html: `<p>${block.map((line) => line.map(spanHtml).join("")).join("<br>")}</p>`,
  };
}

function fits(c: MessageChunk, maxBytes: number, maxChars: number): boolean {
  return c.body.length <= maxChars && Buffer.byteLength(JSON.stringify({ body: c.body, formatted_body: c.html })) <= maxBytes;
}

/** `a` and `b` as one message, or null when it would be over the limits. */
export function joinChunks(a: MessageChunk, b: MessageChunk, maxBytes = CONTENT_MAX_BYTES, maxChars = CHUNK_MAX): MessageChunk | null {
  const joined = { body: `${a.body}\n\n${b.body}`, html: a.html + b.html };
  return fits(joined, maxBytes, maxChars) ? joined : null;
}

/**
 * `text` as messages within the limits of `sendChunks`, split between blocks, and inside a block only when it is too
 * large by itself. A line is never split: whoever builds it bounds the text it quotes.
 */
export function richChunks(text: RichText, maxBytes = CONTENT_MAX_BYTES, maxChars = CHUNK_MAX): MessageChunk[] {
  const out: MessageChunk[] = [];
  const add = (block: Block): void => {
    const chunk = renderBlock(block);
    if (block.length > 1 && !fits(chunk, maxBytes, maxChars)) {
      const half = block.length >> 1;
      add(block.slice(0, half));
      add(block.slice(half));
      return;
    }
    const last = out.at(-1);
    const joined = last && joinChunks(last, chunk, maxBytes, maxChars);
    if (joined) out[out.length - 1] = joined;
    else out.push(chunk);
  };
  for (const block of text) if (block.length > 0) add(block);
  return out;
}
