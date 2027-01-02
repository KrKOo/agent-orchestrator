// What the Matrix bot's listings and notices say: pure functions from plain data (loaded by `matrix-data.ts`) to
// `RichText`, separate from command handling and sending (`matrix.ts`). Titles, names, errors, tool calls and labels are
// untrusted or arbitrary: each of them goes through `safe` before it is put into a line.
import { type AssistantAction, type AssistantActionStatus, type AssistantState, type InterventionChoice, RETRYABLE_STATUSES, type RunStatus, type TaskIntegration, type TaskStatus } from "@orch/protocol";
import { safeSlice } from "./github/sanitize";
import { type OpenRequest, summarizeToolCall, type UnansweredRequest } from "./manager";
import { type Block, CONTENT_MAX_BYTES, joinChunks, type Line, type MessageChunk, type RichText, richChunks, sendChunks, type Span } from "./matrix-format";
import { isTerminal } from "./runs";
import { OPEN_TASK_STATUSES } from "./tasks";

// ---- Vocabulary ----------------------------------------------------------------------------------

/** An icon is decoration: it is only ever shown together with its word. */
export interface Label {
  icon: string;
  word: string;
}

export const RUN_LABELS: Record<RunStatus, Label> = {
  queued: { icon: "⏳", word: "queued" },
  awaiting_approval: { icon: "🔑", word: "needs approval" },
  assigned: { icon: "🚀", word: "starting" },
  running: { icon: "▶️", word: "running" },
  awaiting_input: { icon: "✋", word: "waiting" },
  succeeded: { icon: "✅", word: "finished" },
  failed: { icon: "❌", word: "failed" },
  cancelled: { icon: "🚫", word: "cancelled" },
};

export const TASK_LABELS: Record<TaskStatus, Label> = {
  active: { icon: "🟢", word: "active" },
  needs_input: { icon: "❗", word: "needs you" },
  done: { icon: "✅", word: "done" },
  archived: { icon: "📦", word: "archived" },
};

export const labelText = (l: Label): string => `${l.icon} ${l.word}`;

// ---- Data ----------------------------------------------------------------------------------------

export interface RunState {
  id: string;
  status: RunStatus;
  /** Who has to answer (or approve) before the run goes on. */
  waitsFor: "user" | "manager" | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface RunOverview extends RunState {
  name: string;
  startedAt: number | null;
  /** The run is a retry in progress: `createdAt` and `startedAt` are those of its first attempt. */
  retried: boolean;
  error: string | null;
  /** The step the run is at or, when it failed or was cancelled, ended at; `position` counts from 1. */
  step: { id: string; name: string; position: number; total: number } | null;
  /** `http(s)` URLs of pull requests the run opened. */
  pullRequests: string[];
}

export interface TaskOverview {
  id: string;
  title: string;
  status: TaskStatus;
  /** The manager asked a question with choices that nobody answered (`!pick` answers it). */
  openQuestion: boolean;
  /** `status`: the live manager run's, else the last one's; null before the first. `busy`: it has messages to work on. */
  manager: { status: RunStatus | null; busy: boolean };
  /** The first repository, which is the manager's workspace, while it is an unfinished copy; null for any other. */
  copy: "copying" | "failed" | null;
  /** The task's worker runs, in any order. */
  runs: RunState[];
}

// ---- Text helpers --------------------------------------------------------------------------------

const TITLE_MAX = 200;
const ERROR_MAX = 200;
const LABEL_MAX = 120;
/** Cap of a quoted question and tool call. */
const QUOTE_MAX = 300;
/** Runs one `!runs` listing shows. */
export const RUNS_SHOWN_MAX = 15;

/** Line breaks, other control characters and the marks that reorder text. */
const CONTROL_RE = /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
/** Invisible; clients turn plain URLs, addresses and Matrix ids into links and pills, which it breaks up. */
const BREAK = "\u200b";

/**
 * Starts every action card of the assistant, and is in nothing else the bot sends while the room shows the assistant's chat:
 * users tell a card from an imitation in the bot's messages by it. Everything else sent there goes through
 * `withoutCardMark`, also the bot's own words. Messages from before the binding and those of other senders can contain it,
 * and other rooms show it as it is.
 */
const CARD_MARK = "✋";
/** The mark and the hands that look like it. */
const CARD_MARKS_RE = /[✋🤚🖐]/gu;
const withoutMarks = (text: string): string => text.replace(CARD_MARKS_RE, "□");

/** `text` on one line (whitespace runs collapsed), cut to `max` characters with an ellipsis. */
export function clip(text: string, max: number): string {
  const line = text.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${safeSlice(line, max - 1)}…`;
}

/** Arbitrary text for a span: one bounded line that clients cannot turn into links or mentions. */
export function safe(text: string, max = LABEL_MAX): string {
  return clip(text, max)
    .replaceAll("@", `@${BREAK}`)
    .replace(/#(?=[^\s:]+:\S)/g, `#${BREAK}`)
    .replace(/local(?=host)/gi, `$&${BREAK}`)
    // Any `scheme:` directly followed by text: which ones a client links is up to it.
    .replace(/(?<=[a-z][a-z\d+.-]*):(?=\S)|:(?=\/\/)/gi, `:${BREAK}`)
    .replace(/(?<=\S)\.(?=[\p{L}\p{N}-]*\p{L})/gu, `.${BREAK}`);
}

const bold = (text: string, max = TITLE_MAX): Span => ({ bold: safe(text, max) });
export const code = (text: string): Span => ({ code: text });
export const usage = (command: string): RichText => line("Usage: ", code(command));
/** One block of one line. */
export const line = (...spans: Span[]): RichText => [[spans]];

export const shortTaskId = (id: string): string => id.slice(0, 8);
/**
 * The shortest start of task `id` (at least `shortTaskId`'s 8 characters) that names it alone among `ids`, for commands.
 * ULID starts are timestamps, so tasks created close together share their first characters. An all-digit start would
 * read as a `!tasks` number.
 */
export function taskSelector(id: string, ids: readonly string[]): string {
  const others = ids.filter((other) => other !== id).map((other) => other.toLowerCase());
  for (let len = shortTaskId(id).length; len < id.length; len++) {
    const start = id.slice(0, len).toLowerCase();
    if (!/^\d+$/.test(start) && !others.some((other) => other.startsWith(start))) return id.slice(0, len);
  }
  return id;
}
// ULID prefixes are timestamps, so run ids (started in bursts) are shortened to their random tail, as in the web UI.
export const shortRunId = (id: string): string => id.slice(-8);
/** `ref#request`: how commands and replies name one request of a run (request ids are runner ULIDs: their tail). */
export const requestRef = (ref: string, ev: UnansweredRequest): string => `${ref}#${ev.payload.requestId.slice(-8)}`;

/** The two largest units of a time span: `45 s`, `12 min`, `2 h 5 min`, `3 d 4 h`. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const two = (a: string, rest: number, unit: string) => (rest === 0 ? a : `${a} ${rest} ${unit}`);
  return h < 24 ? two(`${h} h`, min % 60, "min") : two(`${Math.floor(h / 24)} d`, h % 24, "h");
}

/** `YYYY-MM-DD HH:MMZ` in UTC, so it reads the same whatever the server's time zone. */
export function utcTime(ts: number): string {
  const iso = new Date(ts).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

const ago = (ts: number, now: number): string => (now - ts < 5_000 ? "just now" : `${duration(now - ts)} ago`);

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A link for an `http(s)` URL without credentials, labelled `owner/repo#n` for a pull request; else null. */
export function link(raw: string): Extract<Span, { href: string }> | null {
  const url = URL.parse(raw.trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") return null;
  const pr = /\/([\w.-]+\/[\w.-]+)\/pulls?\/(\d+)\/?$/.exec(url.pathname);
  return { href: url.href, label: pr ? `${pr[1]}#${pr[2]}` : url.href };
}

// ---- Runs ----------------------------------------------------------------------------------------

/** The run's status in words; a run waiting for somebody says for whom. */
export function runLabel(run: Pick<RunState, "status" | "waitsFor">): Label {
  if (run.waitsFor === null || run.status === "awaiting_approval") return RUN_LABELS[run.status];
  const { icon, word } = RUN_LABELS.awaiting_input;
  return { icon, word: `${word} for ${run.waitsFor === "user" ? "you" : "the manager"}` };
}

const COUNT_ORDER = [
  RUN_LABELS.running.word,
  RUN_LABELS.assigned.word,
  "waiting for you",
  "waiting for the manager",
  RUN_LABELS.awaiting_input.word,
  RUN_LABELS.queued.word,
  RUN_LABELS.succeeded.word,
  RUN_LABELS.failed.word,
  RUN_LABELS.cancelled.word,
];

/** `2 running · 1 waiting for you · 3 finished`; a run needing the user's approval counts as waiting for them. */
export function runCounts(runs: readonly Pick<RunState, "status" | "waitsFor">[]): string {
  const counts = new Map<string, number>();
  for (const run of runs) {
    const word = run.waitsFor === "user" ? "waiting for you" : runLabel(run).word;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return COUNT_ORDER.filter((w) => counts.has(w))
    .map((w) => `${counts.get(w)} ${w}`)
    .join(" · ");
}

/** Runs waiting for the user first, then the other live ones, then finished ones; the newest first in each group. */
export function orderRuns<T extends RunState>(runs: readonly T[]): T[] {
  const rank = (r: RunState) => (r.waitsFor === "user" ? 0 : isTerminal(r.status) ? 2 : 1);
  const time = (r: RunState) => r.finishedAt ?? r.createdAt;
  return [...runs].sort((a, b) => rank(a) - rank(b) || time(b) - time(a) || (a.id < b.id ? 1 : -1));
}

function runTiming(run: RunOverview, now: number): string {
  if (isTerminal(run.status)) return run.finishedAt === null ? "" : ` ${ago(run.finishedAt, now)}`;
  if (run.retried) return ` (retried) · ${run.startedAt === null ? "created" : "first started"} ${ago(run.startedAt ?? run.createdAt, now)}`;
  if (run.startedAt === null) return ` · created ${ago(run.createdAt, now)}`;
  return run.status === "running" && run.waitsFor === null ? ` for ${duration(now - run.startedAt)}` : ` · started ${ago(run.startedAt, now)}`;
}

const stepText = (step: NonNullable<RunOverview["step"]>, max?: number): string => `Step ${step.position} of ${step.total}: ${safe(step.name, max)}`;

/**
 * One run: name and id, status and time, step, and what it left behind. `ref` names the run in commands; `requests` is
 * the command listing the task's open requests, shown when the user must answer one.
 */
export function runBlock(run: RunOverview, ref: string, opts: { now?: number; requests?: string } = {}): Block {
  const now = opts.now ?? Date.now();
  const block: Block = [[bold(run.name), " · ", code(ref)], [`${labelText(runLabel(run))}${runTiming(run, now)}`]];
  if (run.step) {
    const { id, name } = run.step;
    const line: Line = [stepText(run.step)];
    // `!retry` takes the step's id.
    if (RETRYABLE_STATUSES.includes(run.status) && id !== name) line.push(" (", code(id), ")");
    block.push(line);
  }
  if (run.status === "failed" && run.error) block.push([`Error: ${safe(run.error, ERROR_MAX)}`]);
  const links = run.pullRequests.flatMap((url) => link(url) ?? []);
  if (links.length > 0) block.push([`${links.length === 1 ? "Pull request" : "Pull requests"}: `, ...links.flatMap((l, i) => (i === 0 ? [l] : [", ", l]))]);
  if (run.status === "awaiting_approval") block.push(["Next: ", code(`!approve ${ref}`)]);
  else if (run.waitsFor === "user" && opts.requests !== undefined) block.push(["Next: ", code(opts.requests)]);
  return block;
}

/** ` 2` for commands on a task named by `selector`, nothing for the room's own task. */
const arg = (selector: string): string => (selector === "" ? "" : ` ${selector}`);

/**
 * `shown`: the first runs of `orderRuns(all)`, in that order. `selector` names the task in commands (empty for the
 * room's own), as does `refPrefix` in run references.
 */
export function runsView(
  title: string,
  all: readonly RunState[],
  shown: readonly RunOverview[],
  opts: { selector: string; refPrefix: string; now?: number },
): RichText {
  if (all.length === 0) return [[[bold(title), " has no runs yet."]]];
  const requests = `!requests${arg(opts.selector)}`;
  const text: RichText = [[["Runs of ", bold(title)], [runCounts(all)]]];
  for (const run of shown) text.push(runBlock(run, opts.refPrefix + shortRunId(run.id), { requests, ...(opts.now !== undefined ? { now: opts.now } : {}) }));
  if (shown.length < all.length) {
    const ids = new Set(shown.map((r) => r.id));
    const rest = all.filter((r) => !ids.has(r.id));
    text.push([[`${plural(rest.length, "more run")} not shown: ${runCounts(rest)}. The web UI lists all of them.`]]);
  }
  return text;
}

// ---- Tasks ---------------------------------------------------------------------------------------

const waitingForUser = (t: TaskOverview): RunState[] => t.runs.filter((r) => r.waitsFor === "user");

const isOpen = (t: TaskOverview): boolean => OPEN_TASK_STATUSES.some((s) => s === t.status);

/** Whether a question waits for `!pick`: also in an `active` task, which reopening makes of one without an answer. */
const asksUser = (t: TaskOverview): boolean => t.openQuestion && isOpen(t);

/** The state of the copy no manager can start before; null when none is in the way (a live manager keeps its workspace). */
function blockingCopy(t: TaskOverview): TaskOverview["copy"] {
  const managerLive = t.manager.status !== null && !isTerminal(t.manager.status);
  return isOpen(t) && !managerLive ? t.copy : null;
}

/** Whether the task needs an answer or a message in its chat. A failed copy is only retried by one. */
const needsMessage = (t: TaskOverview): boolean => t.status === "needs_input" || asksUser(t) || blockingCopy(t) === "failed";

/** Whether the task goes on only after the user did something. */
export function needsUser(t: TaskOverview): boolean {
  return needsMessage(t) || waitingForUser(t).length > 0;
}

/** Tasks needing the user first, then open ones, then done ones; the given order in each group. */
export function orderTasks<T extends TaskOverview>(tasks: readonly T[]): T[] {
  const rank = (t: TaskOverview) => (needsUser(t) ? 0 : t.status === "active" ? 1 : 2);
  return [...tasks].sort((a, b) => rank(a) - rank(b));
}

const managerStopped = (t: TaskOverview): boolean => t.manager.status === "failed" || t.manager.status === "cancelled";

/** What an active task that does not need the user is doing. */
function activity(t: TaskOverview): string {
  const has = (status: RunStatus) => t.runs.some((r) => r.status === status && r.waitsFor === null);
  if (has("running") || has("assigned") || (t.manager.busy && t.manager.status === "running")) return "working";
  if (blockingCopy(t) === "copying") return "waiting for its repository to be copied";
  if (t.runs.some((r) => r.waitsFor === "manager")) return "waiting, a run needs an answer from the manager";
  if (t.manager.status === "assigned") return "the manager is starting";
  if (has("queued") || t.manager.status === "queued") return "waiting for a runner";
  const last = t.runs.filter((r) => isTerminal(r.status)).sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))[0];
  if (last?.status === "failed") return "the last run failed";
  return "waiting, nothing is running";
}

/** `❗ needs you: a run waits for you`, `🟢 active: working`, `✅ done`. */
export function taskHeadline(t: TaskOverview): string {
  if (!needsUser(t)) return t.status === "active" ? `${labelText(TASK_LABELS.active)}: ${activity(t)}` : labelText(TASK_LABELS[t.status]);
  const why: string[] = [];
  if (asksUser(t)) why.push("the manager asked you a question");
  if (blockingCopy(t) === "failed") why.push("copying the repository failed");
  else if (t.status === "needs_input" && !t.openQuestion) why.push(managerStopped(t) ? "the manager stopped" : "the manager waits for your message");
  const waiting = waitingForUser(t).length;
  if (waiting > 0) why.push(waiting === 1 ? "a run waits for you" : `${waiting} runs wait for you`);
  return `${labelText(TASK_LABELS.needs_input)}: ${why.join(", and ")}${isOpen(t) ? "" : ` (the task is ${TASK_LABELS[t.status].word})`}`;
}

/** The commands that act on what the task needs, one line each. `selector`: see `runsView`. */
function nextSteps(t: TaskOverview, selector: string): Block {
  const steps: Block = [];
  if (needsMessage(t)) {
    const purpose = blockingCopy(t) === "failed" ? " to retry the copying" : managerStopped(t) ? " to restart the manager" : "";
    const answer: Line = asksUser(t) ? [code("!pick")] : [`send a message here${purpose}`];
    steps.push(selector === "" ? ["Next: ", ...answer] : ["Next: ", code(`!use ${selector}`), ", then ", ...answer]);
  }
  if (waitingForUser(t).length > 0) steps.push(["Next: ", code(`!requests${arg(selector)}`)]);
  if (steps.length === 0 && t.status === "active" && activity(t) === "the last run failed") steps.push(["See why: ", code(`!runs${arg(selector)}`)]);
  return steps;
}

/** One task of a listing. `n`: its number, which commands take; `own`: it is the task the room follows. */
export function taskBlock(t: TaskOverview, n: number, own: boolean): Block {
  return [
    [{ bold: `${n}. ${safe(t.title, TITLE_MAX)}` }, ...(own ? [" (this room's task)"] : [])],
    [taskHeadline(t)],
    ...nextSteps(t, own ? "" : String(n)),
    [`Runs: ${runCounts(t.runs) || "none yet"} · id `, code(shortTaskId(t.id))],
  ];
}

/**
 * `tasks` numbered as given (`orderTasks`), so that the caller's numbers and the shown ones cannot differ. `canCreate`:
 * the server config lets `!new` create tasks.
 */
export function tasksView(tasks: readonly TaskOverview[], ownId: string | undefined, canCreate: boolean): RichText {
  if (tasks.length === 0) return line("There are no tasks. ", ...(canCreate ? [code("!new [title]"), " opens a draft of a new one."] : ["Create one in the web UI."]));
  return tasks.map((t, i) => taskBlock(t, i + 1, t.id === ownId));
}

function managerWords(t: TaskOverview): string {
  const closed = !isOpen(t);
  const copy = blockingCopy(t);
  if (copy !== null) return copy === "copying" ? "starts once the repository is copied" : "cannot start, copying the repository failed";
  switch (t.manager.status) {
    case null:
      return "not started yet";
    case "queued":
    case "awaiting_approval":
      return "waiting for a runner";
    case "assigned":
      return "starting";
    case "running":
    case "awaiting_input":
      return t.manager.busy ? "working" : "idle, ready for messages";
    case "succeeded":
      return closed ? "not running" : "not running, a message starts it again";
    case "failed":
      return closed ? "not running" : "failed, a message restarts it";
    case "cancelled":
      return closed ? "not running" : "stopped, a message restarts it";
  }
}

export function statusView(t: TaskOverview, integration: TaskIntegration, selector: string): RichText {
  const next = nextSteps(t, selector);
  const text: RichText = [
    [[bold(t.title), " · id ", code(shortTaskId(t.id))], [taskHeadline(t)], ...(next.length > 0 ? next : [["There is nothing you need to do."]])],
    [[`Manager: ${managerWords(t)}`], [`Runs: ${runCounts(t.runs) || "none yet"}`]],
  ];
  for (const [key, entry] of Object.entries(integration)) {
    const repo = key.startsWith("gitea:") ? `${key.slice("gitea:".length)} (Gitea)` : key;
    const block: Block = [[bold(repo)], ["Integration branch: ", code(clip(entry.branch, TITLE_MAX))]];
    if (entry.finalPr) block.push(["Final pull request: ", link(entry.finalPr.url) ?? `#${entry.finalPr.number}`]);
    text.push(block);
  }
  return text;
}

/** Notice of a status change made elsewhere; null for one that is not announced. */
export function statusNotice(title: string, status: TaskStatus, openQuestion: boolean): RichText | null {
  const head = (words: string): Line => [`${TASK_LABELS[status].icon} `, bold(title), ` ${words}`];
  switch (status) {
    case "needs_input":
      return [[head(`${TASK_LABELS.needs_input.word}.`), openQuestion ? ["Next: ", code("!pick")] : ["Next: send a message here"]]];
    case "done":
      return [[head(`is ${TASK_LABELS.done.word}.`)]];
    case "active":
      return [[head(`is ${TASK_LABELS.active.word} again.`)]];
    case "archived":
      return null;
  }
}

// ---- Dashboard -----------------------------------------------------------------------------------

/** Tasks the dashboard shows, and active runs of each. */
export const DASHBOARD_TASKS_MAX = 10;
export const DASHBOARD_RUNS_MAX = 5;
/** Caps of a title, and of a run's or step's name: shorter than in the listings, so that a line stays readable. */
const DASHBOARD_TITLE_MAX = 80;
const DASHBOARD_NAME_MAX = 60;
/** A longer pull request URL is left out: it comes from a step's output, and the message has to fit into one event. */
const DASHBOARD_URL_MAX = 200;
/** An edit carries the text twice (`m.new_content` and the fallback), so half of what one message may have. */
export const DASHBOARD_MAX_BYTES = CONTENT_MAX_BYTES / 2;
/** `9999 d 23 h`: no real age takes more characters. */
const DASHBOARD_AGE_MAX_MS = (9_999 * 24 + 23) * 3_600_000;

/** What the dashboard shows of a task besides its overview. */
export interface DashboardDetail {
  /** The task in commands, which work the same in every room. */
  selector: string;
  /** The first of its `activeRuns`. */
  runs: RunOverview[];
}

/** The runs that have not ended, in the order of the listings. */
export function activeRuns(t: TaskOverview): RunState[] {
  return orderRuns(t.runs.filter((r) => !isTerminal(r.status)));
}

function dashboardRun(run: RunOverview, now: number): Line {
  const line: Line = [`• ${safe(run.name, DASHBOARD_NAME_MAX)}: ${labelText(runLabel(run))}${runTiming(run, now)}`];
  if (run.step) line.push(` · ${stepText(run.step, DASHBOARD_NAME_MAX)}`);
  const [first, ...more] = run.pullRequests.flatMap((url) => link(url) ?? []).filter((l) => l.href.length <= DASHBOARD_URL_MAX);
  if (first) line.push(" · Pull request: ", first, more.length > 0 ? ` and ${more.length} more` : "");
  return line;
}

function dashboardTask(t: TaskOverview, { selector, runs }: DashboardDetail, now: number): Block {
  const block: Block = [[bold(t.title, DASHBOARD_TITLE_MAX), " · id ", code(selector)], [taskHeadline(t)], ...nextSteps(t, selector)];
  for (const run of runs) block.push(dashboardRun(run, now));
  const shown = new Set(runs.map((r) => r.id));
  const rest = activeRuns(t).filter((r) => !shown.has(r.id));
  if (rest.length > 0) block.push([`… and ${plural(rest.length, "more run")}: ${runCounts(rest)}`]);
  const ended = t.runs.filter((r) => isTerminal(r.status));
  if (ended.length > 0) block.push([`Ended runs: ${runCounts(ended)}`]);
  else if (t.runs.length === 0) block.push(["Runs: none yet"]);
  return block;
}

const DASHBOARD_HEAD: Line = [{ bold: "Dashboard" }];

function dashboardText(tasks: readonly TaskOverview[], details: readonly DashboardDetail[], now: number): RichText {
  const waiting = (list: readonly TaskOverview[]): number => list.filter(needsUser).length;
  const needs = (n: number): string => `${n} ${n === 1 ? "needs" : "need"} you`;
  const summary = tasks.length === 0 ? "There are no active tasks." : plural(tasks.length, "active task") + (waiting(tasks) > 0 ? ` · ${needs(waiting(tasks))}` : "");
  const text: RichText = [[DASHBOARD_HEAD, [summary]], ...details.map((d, i) => dashboardTask(tasks[i]!, d, now))];
  const rest = tasks.slice(details.length);
  if (rest.length > 0) {
    text.push([[`… and ${plural(rest.length, "more task")}${waiting(rest) > 0 ? `, ${needs(waiting(rest))}` : ""}. `, code("!tasks"), " lists all of them."]]);
  }
  text.push([[`Last updated: ${utcTime(now)} (UTC). Times above are as of then.`]]);
  return text;
}

/**
 * The open `tasks` (`orderTasks`) as one message; `details[i]` belongs to `tasks[i]`, later tasks are only counted. Shows
 * fewer tasks when they would not fit into one event as an edit. `key` differs whenever `message` does, except for ages
 * and the update time.
 */
export function dashboardView(
  tasks: readonly TaskOverview[],
  details: readonly DashboardDetail[],
  now: number,
): { key: string; message: MessageChunk } {
  // Measured with every run at the widest age: as time passes, tasks neither appear nor vanish, and the message fits.
  const ageless = details.map((d) => ({
    ...d,
    runs: d.runs.map((r) => ({ ...r, createdAt: 0, startedAt: r.startedAt === null ? null : 0 })),
  }));
  for (let shown = details.length; ; shown--) {
    const [measured, ...more] = richChunks(dashboardText(tasks, ageless.slice(0, shown), DASHBOARD_AGE_MAX_MS), DASHBOARD_MAX_BYTES);
    if (more.length > 0 && shown > 0) continue;
    return { key: measured!.html, message: richChunks(dashboardText(tasks, details.slice(0, shown), now), DASHBOARD_MAX_BYTES)[0]! };
  }
}

/** What a dashboard message becomes once a newer one replaced it. */
export const DASHBOARD_CLOSED: MessageChunk = richChunks([
  [DASHBOARD_HEAD, ["This dashboard is no longer updated: a newer one replaced it. ", code("!dashboard"), " posts a new one."]],
])[0]!;

// ---- Requests ------------------------------------------------------------------------------------

/** `1. Label`, with the id where it is not just the label again: commands take the number, the id or the label. */
export function choiceLines(choices: readonly InterventionChoice[]): Line[] {
  return choices.map((c, i) => {
    const label = safe(c.label);
    return label.toLowerCase() === c.id ? [`${i + 1}. ${label}`] : [`${i + 1}. ${label} (`, code(c.id), ")"];
  });
}

/**
 * Whether `text` is `label` as `choiceLines` shows it, also when copied from there with the characters `safe` adds, or
 * from the assistant's room, which shows no `CARD_MARK`.
 */
export function isShownLabel(label: string, text: string, assistantRoom = false): boolean {
  const shown = safe(label);
  return (assistantRoom ? withoutMarks(shown) : shown).replaceAll(BREAK, "").toLowerCase() === clip(text, Infinity).replaceAll(BREAK, "").toLowerCase();
}

/** The choices of a manager question, with the command that answers it. */
export function questionView(choices: readonly InterventionChoice[]): RichText {
  return [[["Answer with ", code("!pick <n>"), ":"], ...choiceLines(choices)]];
}

export function toolCallText(ev: Extract<OpenRequest, { type: "acp.permission_request" }>): string {
  return safe(summarizeToolCall(ev.payload.toolCall), QUOTE_MAX);
}

/** The session `!answer` chats with: the gate's preselected one, else the first. */
export function gateSession(gate: Extract<OpenRequest, { type: "intervention.request" }>): string | undefined {
  return gate.payload.session ?? gate.payload.sessions[0]?.id;
}

type PermissionOption = Extract<OpenRequest, { type: "acp.permission_request" }>["payload"]["options"][number];

/**
 * The option `!allow` picks without an id: the only `allow_once` one, else the only `allow*` one. Several (or no)
 * candidates need an explicit id, since guessing could grant more than meant (`allow_always`).
 */
export function defaultAllow(options: PermissionOption[]): PermissionOption | undefined {
  const once = options.filter((o) => o.kind === "allow_once");
  if (once.length === 1) return once[0];
  const allow = options.filter((o) => o.kind.startsWith("allow"));
  return allow.length === 1 ? allow[0] : undefined;
}

/** Option ids shown in a command: complete, and nothing clients could turn into a link or mention. */
const COMMAND_ID_RE = /^[\w-]{1,64}$/;

/**
 * One open request: what it asks and the commands that answer it. The commands name the request, so they cannot answer a
 * different one opened after the user read this. `run` is missing only for a run that was deleted meanwhile.
 */
export function requestBlock(ref: string, ev: UnansweredRequest, run: RunOverview | undefined): Block {
  const at = requestRef(ref, ev);
  // Flows may pause without a message; then there is no question to show.
  const question = ev.type === "acp.permission_request" ? "" : safe(ev.payload.message, QUOTE_MAX);
  const asks = {
    "acp.permission_request": "asks for permission",
    "intervention.request": question === "" ? "is paused and waits for an answer" : "asks a question",
    "acp.elicitation_request": "asks you to fill in a form",
  };
  const who: Line = run ? [bold(run.name), " · ", code(ref)] : ["Run ", code(ref)];
  const block: Block = [who, [`${RUN_LABELS.awaiting_input.icon} ${asks[ev.type]}`]];
  // Requests the manager answers are listed too: the user may be faster, but does not have to act.
  if (run?.waitsFor === "manager") block.push(["The manager is asked too; you may answer first."]);
  if (ev.stepId !== undefined) block.push([`Step: ${safe(run?.step?.id === ev.stepId ? run.step.name : ev.stepId)}`]);
  if (ev.type === "acp.permission_request") {
    block.push(["Tool: ", code(toolCallText(ev))]);
    const { options } = ev.payload;
    const allowCommand = (o: PermissionOption): Span => {
      if (COMMAND_ID_RE.test(o.optionId)) return code(`!allow ${at} ${o.optionId}`);
      return o === defaultAllow(options) ? code(`!allow ${at}`) : "choose it in the web UI";
    };
    for (const o of options) if (o.kind.startsWith("allow")) block.push([`${safe(o.name)}: `, allowCommand(o)]);
    block.push([`${safe(options.find((o) => o.kind.startsWith("reject"))?.name ?? "Deny")}: `, code(`!deny ${at}`)]);
    return block;
  }
  if (question !== "") block.push([`Question: ${question}`]);
  if (ev.type === "acp.elicitation_request") {
    block.push(["Next: answer it in the web UI"]);
    return block;
  }
  const p = ev.payload;
  if (p.error !== undefined) block.push([`Your last answer did not work: ${safe(p.error, ERROR_MAX)}`]);
  if (p.choices) block.push(...choiceLines(p.choices));
  block.push(["Continue: ", code(p.choices ? `!continue ${at} <n>` : `!continue ${at}`)]);
  if (gateSession(ev) !== undefined) block.push(["Reply to the agent: ", code(`!answer ${at} <text>`)]);
  if (p.repeat) block.push([`Repeat (pass ${p.repeat.iteration} of ${p.repeat.maxIterations}): `, code(`!repeat ${at}`)]);
  return block;
}

// ---- Assistant -----------------------------------------------------------------------------------

/** How commands name an action: the random tail of its id. */
export const actionRef = (action: Pick<AssistantAction, "id">): string => action.id.slice(-8);
/** Characters of a summary on one line of a card. */
const CARD_LINE_MAX = 1_000;

const actionTitle = (action: AssistantAction): string => safe(action.summary.split("\n")[0]!, TITLE_MAX);

/** A message for the assistant's room that is no card. Applied to the finished HTML, since Markdown can write the mark as an entity too. */
export function withoutCardMark(chunks: readonly MessageChunk[]): MessageChunk[] {
  return chunks.map(({ body, html }) => ({ body: withoutMarks(body), html: withoutMarks(html) }));
}

/**
 * An action to decide on, with the server's whole summary: the user confirms what it says, so nothing is cut. A part of
 * a line that is too long for one is marked, so that no quoted text can pass for a line of its own.
 */
export function actionCard(action: AssistantAction): RichText {
  const ref = actionRef(action);
  const summary = action.summary.split("\n").flatMap((text): Line[] => {
    const chars = [...text];
    const lines: Line[] = [[code(chars.slice(0, CARD_LINE_MAX).join(""))]];
    for (let i = CARD_LINE_MAX; i < chars.length; i += CARD_LINE_MAX) lines.push(["↪ ", code(chars.slice(i, i + CARD_LINE_MAX).join(""))]);
    return lines;
  });
  return [
    [[{ bold: `${CARD_MARK} The assistant asks for your confirmation` }, " · ", code(ref)], ...summary],
    [["Run it: ", code(`!confirm ${ref}`)], ["Decline it: ", code(`!reject ${ref}`)], [`Until ${utcTime(action.expiresAt)} (UTC).`]],
  ];
}

/** One line per open action, when a command has to say which one it means. */
export function actionLines(actions: readonly AssistantAction[]): Block {
  return actions.map((a): Line => ["• ", code(actionRef(a)), ` ${actionTitle(a)}`]);
}

const ACTION_WORDS: Record<Exclude<AssistantActionStatus, "pending">, Label> = {
  running: { icon: "▶️", word: "was confirmed and runs now" },
  succeeded: { icon: "✅", word: "is done" },
  failed: { icon: "❌", word: "was run and failed" },
  rejected: { icon: "🚫", word: "was rejected, so it was not run" },
  expired: { icon: "⌛", word: "was not confirmed in time, so it was not run" },
  outdated: { icon: "⚠️", word: "was not run: what it would change has changed since it was proposed" },
  interrupted: { icon: "❔", word: "has an unknown outcome: the server stopped while it ran" },
};

function actionLabel(action: AssistantAction): Label {
  if (action.status === "pending") return { icon: CARD_MARK, word: "waits for your confirmation" };
  // "New chat" expires what still waits, before its time.
  if (action.status === "expired" && action.decidedAt !== null && action.decidedAt < action.expiresAt) {
    return { icon: "⌛", word: "was not run, because a new chat was started" };
  }
  return ACTION_WORDS[action.status];
}

/** What became of an action; `where`: ` in the web UI` when it was decided there; `replaced`: a newer proposal of the same call made it outdated. */
export function actionOutcome(action: AssistantAction, { where, replaced }: { where: string; replaced: boolean }): MessageChunk[] {
  const { icon, word } = actionLabel(action);
  const decided = action.status === "running" || action.status === "rejected";
  const block: Block = [[`${icon} Action `, code(actionRef(action)), ` ${word}${decided && where !== "" ? ` (decided${where})` : ""}.`], [actionTitle(action)]];
  if (action.status === "interrupted") block.push(["It may or may not have taken effect. It will not be run again."]);
  else if (action.status === "outdated") block.push([replaced ? "The assistant has proposed it again; the new proposal takes its place." : "Ask the assistant to propose it again if you still want it."]);
  const head = richChunks([block]);
  if (action.result === null) return head;
  const result = sendChunks((action.status === "failed" ? "Error: " : "Result: ") + action.result);
  const joined = joinChunks(head.at(-1)!, result[0]!);
  if (joined === null) return [...head, ...result];
  head[head.length - 1] = joined;
  return head.concat(result.slice(1));
}

/** The answer to a command for an action that was decided before. */
export function actionLate(action: AssistantAction): RichText {
  return line("Nothing was done. Action ", code(actionRef(action)), ` was decided before: it ${actionLabel(action).word}.`);
}

/** What the assistant is doing, in words. */
export function assistantWords(state: AssistantState): string {
  switch (state.state) {
    case "starting":
      return "⏳ starting";
    case "working":
      return `▶️ working${state.tool === undefined ? "" : ` (${safe(state.tool)})`}`;
    case "idle":
      return "🟢 ready for messages";
    case "unavailable":
      return `⚠️ not available. ${state.reason ?? ""}`.trimEnd();
  }
}

// ---- Help ----------------------------------------------------------------------------------------

const HELP: readonly { title: string; commands: readonly [string, string][] }[] = [
  {
    title: "Tasks",
    commands: [
      ["!tasks", "list tasks, those that need you first; their numbers work as <n>"],
      ["!dashboard", "post an overview of all active tasks and their runs that stays up to date; only the newest one, over all rooms, does"],
      ["!status [n|id]", "what a task is doing and whether it needs you"],
      ["!new [title]", "start a new task: I ask for one setting at a time, and you reply with text or a number"],
      ["!skip", "keep the shown value and go on"],
      ["!back", "return to the previous question"],
      ["!create", "create the task, also before the last question, and follow it in this room"],
      ["!discard", "drop the draft"],
      ["!done [n|id]", "mark a task as done"],
      ["!reopen [n|id]", "make a done or archived task active again"],
      ["!archive [n|id]", "archive a task"],
      ["!stop [n|id]", "stop a task's manager"],
    ],
  },
  {
    title: "This room",
    commands: [
      ["!use <n|id>", "follow a task here and show its latest messages; what you write then goes to its manager"],
      ["!pick [n|choice]", "answer the manager's question; without a choice, show the choices"],
      ["!history [seq]", "show the newest messages, or those before message #seq"],
      ["!leave", "stop following the task, or the assistant"],
    ],
  },
  {
    title: "Assistant",
    commands: [
      ["!assistant", "chat with the assistant in this room, the same chat as in the web UI; there already, show what it is doing"],
      ["!confirm [ref]", "run an action the assistant proposed; without the reference its message shows, only when a single one waits and was shown here"],
      ["!reject [ref]", "decline an action, by the same rules"],
      ["!stopreply", "stop the assistant's current reply"],
      ["!newchat [now]", "end this chat and start a new one; with now also while the assistant works or an action is open"],
      ["!model [n|id]", "show the assistant's model and the choices, or change it"],
    ],
  },
  {
    title: "Runs",
    commands: [
      ["!runs [n|id]", "list a task's runs: what they are doing or how they ended"],
      ["!retry <run> [step]", "retry a failed or cancelled run; [step] is the step id !runs shows"],
      ["!cancel <run>", "cancel a run"],
      ["!approve <run>", "let a run that needs approval start"],
    ],
  },
  {
    title: "Answering requests",
    commands: [
      ["!requests [n|id]", "list what runs are asking, with the commands to answer"],
      ["!allow <run>[#request] [option]", "allow a tool call"],
      ["!deny <run>[#request]", "deny a tool call"],
      ["!continue <run>[#request] [choice]", "let a paused run go on, with one of its choices if it has any"],
      ["!answer <run>[#request] <text>", "reply to the agent of a paused run"],
      ["!repeat <run>[#request]", "repeat the loop a paused run is in"],
    ],
  },
];

export const HELP_VIEW: RichText = [
  ...HELP.map(({ title, commands }): Block => [[{ bold: title }], ...commands.map(([command, what]): Line => [code(command), ` — ${what}`])]),
  [
    [{ bold: "Naming things" }],
    ["Without ", code("[n|id]"), " a command acts on this room's task. An id may be shortened to its start."],
    [code("<run>"), " is the 8 characters ", code("!runs"), " shows. For a run of another task put the task in front: ", code("2/GHJKMNPQ"), "."],
    [code("#request"), " names one request, as ", code("!requests"), " shows it. You can leave it out when the run has only one."],
  ],
  [["Other names: ", code("!managers"), " is ", code("!tasks"), ". ", code("!help"), " shows this text."]],
];
