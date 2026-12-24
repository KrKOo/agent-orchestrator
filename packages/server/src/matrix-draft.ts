// Drafts of new tasks in Matrix rooms: `!new` opens one, `!set` and plain text fill it, `!create` turns it into a task.
// A room has at most one. It lives in `matrix_state`, so it survives a restart, and every change commits together with
// the record of the event that made it (`record`), so a redelivered event changes nothing twice. Replies are plain text:
// user text and names are put on one line behind a label, where they cannot open a code fence.
import {
  copyUpstream,
  CreateTaskBody,
  sameRepo,
  TASK_MESSAGE_MAX,
  TASK_REPOS_MAX,
  TASK_TITLE_MAX,
  TaskRepo,
  taskRepoRef,
  TaskSettings,
} from "@orch/protocol";
import { eq, like } from "drizzle-orm";
import { z } from "zod";
import { currentCatalog } from "./api/runners";
import { schema, type Tx } from "./db";
import type { AppDeps } from "./deps";
import { GITEA_NOT_CONFIGURED, giteaRepoError, isCopyRepoName } from "./gitea/workspace";
import { safeSlice } from "./github/sanitize";

const { matrixState } = schema;

/** `matrix_state` keys `draft:<room id>`. */
const DRAFT_KEY_PREFIX = "draft:";
/** A draft is dropped this long after its last change. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Most repositories or models one reply lists. */
export const DRAFT_LIST_MAX = 30;
/** Characters of a description, and of a name or a quoted value, that a reply shows. */
const DESCRIPTION_SHOWN = 300;
const NAME_SHOWN = 200;

export const NO_TASK_SETTINGS = "Tasks cannot be created from Matrix: the server config sets no matrix.taskSettings.";
const NO_DRAFT = "No draft is open in this room (one is dropped after 24 hours without a change). Send !new [title] to open one.";

const S = TaskSettings.shape;
/**
 * What the user can choose. All other settings come from `matrix.taskSettings` when the task is created, so a draft
 * never outlives a change of, for example, the allowed network modes.
 */
const DraftState = z.object({
  /** Empty while missing. */
  title: z.string().max(TASK_TITLE_MAX),
  description: z.string().max(TASK_MESSAGE_MAX),
  repos: S.repos,
  model: z.string().min(1),
  merge: S.merge,
  interventions: S.interventions,
  autoMergeFinal: S.autoMergeFinal,
  maxParallelRuns: S.maxParallelRuns,
  /** The lists as last shown: the numbers the user sends mean those entries, whatever changed since. */
  repoList: z.array(TaskRepo).optional(),
  modelList: z.array(z.string()).optional(),
  updatedAt: z.number(),
});
type DraftState = z.infer<typeof DraftState>;

const FIELDS = ["title", "description", "repo", "model", "merge", "answers", "automerge", "parallel"] as const;
type Field = (typeof FIELDS)[number];
type Problem = { field: Field; text: string };
/** A new value, or why it was refused; `list`: a numbered list the refusal shows. */
type Change = { set: Partial<DraftState> } | { error: string; list?: Partial<DraftState> };

const MERGE_WORDS: Record<TaskSettings["merge"], string> = {
  auto: "the manager picks for each run",
  integration: "work is collected on one branch, then one final pull request",
  direct: "each pull request goes straight to the default branch",
};
const FIX: Record<Field, string> = {
  title: "!set title <text>",
  description: "!set description <text>",
  repo: "!set repo",
  model: "!set model",
  merge: "!set merge <value>",
  answers: "!set answers <value>",
  automerge: "!set automerge <value>",
  parallel: "!set parallel <number>",
};
/** Settings as `CreateTaskBody` names them → the draft field that sets them. */
const SETTING_FIELDS: Record<string, Field> = {
  repos: "repo",
  managerModels: "model",
  merge: "merge",
  interventions: "answers",
  autoMergeFinal: "automerge",
  maxParallelRuns: "parallel",
};

/** `text` on one line without control and text-direction characters, cut to `max` characters. */
export function inline(text: string, max = NAME_SHOWN): string {
  const line = text
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "")
    .trim();
  return line.length <= max ? line : `${safeSlice(line, max - 1)}…`;
}

/** Whether anything of `text` shows: zero-width, text-direction and filler characters alone do not. */
function isVisible(text: string): boolean {
  return /[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
}

/**
 * The first visible line as title, the rest as description; both empty without one. A line too long for a title is cut
 * there and kept whole in the rest.
 */
function splitText(text: string): { title: string; rest: string } {
  const lines = text.split("\n");
  const at = lines.findIndex(isVisible);
  if (at < 0) return { title: "", rest: "" };
  const first = lines[at]!.trim();
  if (first.length <= TASK_TITLE_MAX) return { title: first, rest: lines.slice(at + 1).join("\n").trim() };
  return { title: `${safeSlice(first, TASK_TITLE_MAX - 1)}…`, rest: text };
}

function tooLong(what: string, length: number, max: number): string {
  return `The ${what} would have ${length} characters; at most ${max} are allowed.`;
}

/** A repository as another task may use it: a copy belongs to one task, so it becomes a new copy of its upstream. */
function reusable(repo: TaskRepo): TaskRepo {
  const upstream = copyUpstream(repo);
  if (upstream !== null) return { host: "github", github: upstream, copy: true };
  // Settings stored before tasks knew hosts lack it.
  return { host: repo.host === "gitea" ? "gitea" : "github", github: repo.github, ...(repo.localPath === undefined ? {} : { localPath: repo.localPath }) };
}

/** A copy and its upstream have the same reference but are different choices. */
function sameChoice(a: TaskRepo, b: TaskRepo): boolean {
  return (a.copy === true) === (b.copy === true) && sameRepo(taskRepoRef(a), taskRepoRef(b));
}

/** `repo` with what choosing it means. */
function repoText(repo: TaskRepo): string {
  if (repo.copy) return `${repoName(repo)} – private copy on Gitea, GitHub is never written to`;
  if (repo.host === "gitea") return `${repoName(repo)} – on Gitea`;
  return `${repoName(repo)} – GitHub, ${repo.localPath === undefined ? "cloned by the runner" : `local clone ${inline(repo.localPath)}`}`;
}

/** `repo` as `!set repo` takes it, shortened for a reply. */
function repoName(repo: TaskRepo): string {
  return `${repo.copy ? "copy:" : repo.host === "gitea" ? "gitea:" : ""}${inline(repo.github)}`;
}

/** What a task was created with, for its confirmation. */
export function createdWith(settings: TaskSettings): string[] {
  const label = settings.repos.length === 1 ? "Repository" : "Repositories";
  return [
    `${label}: ${settings.repos.map(repoName).join(", ")}`,
    `Model: ${inline(settings.managerModels.model)}`,
  ];
}

export class MatrixDrafts {
  constructor(private readonly deps: AppDeps) {}

  private get defaults(): TaskSettings | undefined {
    return this.deps.config.matrix?.taskSettings;
  }

  /** The room's open draft; none without `matrix.taskSettings`, and an expired or malformed one counts as none. */
  private get(roomId: string): DraftState | undefined {
    if (!this.defaults) return undefined;
    const row = this.deps.db.select().from(matrixState).where(eq(matrixState.key, DRAFT_KEY_PREFIX + roomId)).get();
    return row && parseDraft(row.value);
  }

  isOpen(roomId: string): boolean {
    return this.get(roomId) !== undefined;
  }

  private save(roomId: string, draft: DraftState, record: (tx: Tx) => void): void {
    const value = JSON.stringify(draft);
    this.deps.db.transaction((tx) => {
      tx.insert(matrixState)
        .values({ key: DRAFT_KEY_PREFIX + roomId, value })
        .onConflictDoUpdate({ target: matrixState.key, set: { value } })
        .run();
      record(tx);
    });
  }

  remove(tx: Tx, roomId: string): void {
    tx.delete(matrixState).where(eq(matrixState.key, DRAFT_KEY_PREFIX + roomId)).run();
  }

  /** Deletes expired and malformed drafts, also of rooms nobody writes in anymore. */
  prune(): void {
    for (const row of this.deps.db.select().from(matrixState).where(like(matrixState.key, `${DRAFT_KEY_PREFIX}%`)).all()) {
      if (!parseDraft(row.value)) this.deps.db.delete(matrixState).where(eq(matrixState.key, row.key)).run();
    }
  }

  // ---- Commands: each returns the reply ------------------------------------------------------------

  /** `!new [text]`; `boundTitle`: the task the room follows now. */
  open(roomId: string, text: string, boundTitle: string | undefined, record: (tx: Tx) => void): string {
    const defaults = this.defaults;
    if (!defaults) return NO_TASK_SETTINGS;
    const existing = this.get(roomId);
    if (existing) {
      return [
        "⚠️ A draft is already open here, so no new one was started.",
        ...(text === "" ? [] : ["The text you sent with !new was not used."]),
        "To start over, send !discard and then !new again.",
        "",
        this.card(existing, boundTitle),
      ].join("\n");
    }
    const { title, rest } = splitText(text);
    if (rest.length > TASK_MESSAGE_MAX) return `No draft was opened. ${tooLong("description", rest.length, TASK_MESSAGE_MAX)}`;
    const draft: DraftState = {
      title,
      description: rest,
      repos: defaults.repos.map(reusable),
      model: defaults.managerModels.model,
      merge: defaults.merge,
      interventions: defaults.interventions,
      autoMergeFinal: defaults.autoMergeFinal,
      maxParallelRuns: defaults.maxParallelRuns,
      updatedAt: Date.now(),
    };
    this.save(roomId, draft, record);
    return this.card(draft, boundTitle);
  }

  /** Plain text in the room: null without an open draft, else it went there (or was refused) and nowhere else. */
  addText(roomId: string, text: string, boundTitle: string | undefined, record: (tx: Tx) => void): string | null {
    const draft = this.get(roomId);
    if (!draft) return null;
    const notSent = boundTitle === undefined ? "It was not sent to a manager." : `It was not sent to the manager of "${inline(boundTitle)}".`;
    if (!isVisible(text)) return `⚠️ A draft is open here, but your text has no visible characters.\nThe draft is unchanged. ${notSent}`;
    const { title, rest } = draft.title === "" ? splitText(text) : { title: draft.title, rest: text };
    const description = [draft.description, rest].filter((s) => s !== "").join("\n\n");
    if (description.length > TASK_MESSAGE_MAX) {
      return [
        "⚠️ A draft is open here, but your text does not fit into it.",
        tooLong("description", description.length, TASK_MESSAGE_MAX),
        `The draft is unchanged. ${notSent}`,
      ].join("\n");
    }
    const next = { ...draft, title, description, updatedAt: Date.now() };
    this.save(roomId, next, record);
    const parts = [...(draft.title === "" ? ["title"] : []), ...(rest === "" ? [] : ["description"])];
    return [
      `📝 Your text went to the draft: ${parts.join(" and ")}.`,
      notSent,
      "",
      this.fieldText(next, "title"),
      this.fieldText(next, "description"),
      "",
      ...this.nextSteps(next),
    ].join("\n");
  }

  /** `!set [field] [value]`. */
  set(roomId: string, arg: string, boundTitle: string | undefined, record: (tx: Tx) => void): string {
    if (!this.defaults) return NO_TASK_SETTINGS;
    const draft = this.get(roomId);
    if (!draft) return NO_DRAFT;
    if (arg === "") return this.card(draft, boundTitle, true);
    const [, name, value] = /^(\S+)\s*([\s\S]*)$/.exec(arg)!;
    const field = FIELDS.find((f) => f === name!.toLowerCase());
    if (!field) return `The draft has no field "${inline(name!)}".\nFields: ${FIELDS.join(", ")}`;
    if (value === "") {
      if (field !== "repo" && field !== "model") return [this.fieldText(draft, field), "", this.allowedText(field)].join("\n");
      // Showing a list is no change of the draft: it does not extend its life.
      if (field === "repo") {
        const known = this.knownRepos();
        this.save(roomId, { ...draft, repoList: known.slice(0, DRAFT_LIST_MAX) }, record);
        return this.repoListText(known);
      }
      const ids = this.modelIds();
      this.save(roomId, { ...draft, modelList: ids.slice(0, DRAFT_LIST_MAX) }, record);
      return this.modelListText(draft, ids);
    }
    const change = this.change(draft, field, value!);
    if ("error" in change) {
      if (change.list) this.save(roomId, { ...draft, ...change.list }, record);
      return `⚠️ Not changed. ${change.error}`;
    }
    const next = { ...draft, ...change.set, updatedAt: Date.now() };
    this.save(roomId, next, record);
    return ["📝 Draft changed.", "", this.fieldText(next, field), "", ...this.nextSteps(next)].join("\n");
  }

  /** `!discard`. */
  discard(roomId: string, record: (tx: Tx) => void): string {
    if (!this.defaults) return NO_TASK_SETTINGS;
    const draft = this.get(roomId);
    if (!draft) return NO_DRAFT;
    this.deps.db.transaction((tx) => {
      this.remove(tx, roomId);
      record(tx);
    });
    return `🗑️ Draft discarded${draft.title === "" ? "" : `: "${inline(draft.title)}"`}. No task was created.`;
  }

  /** `!create [arg]`: the task to create, or why it cannot be. The caller removes the draft in the transaction that stores the task. */
  taskBody(roomId: string, arg: string): { body: CreateTaskBody } | { error: string } {
    const defaults = this.defaults;
    if (!defaults) return { error: NO_TASK_SETTINGS };
    const draft = this.get(roomId);
    if (!draft) return { error: NO_DRAFT };
    if (arg !== "") {
      return { error: "!create takes no text, so nothing was created. Add the text to the draft first, then send only !create." };
    }
    const problems = this.problems(draft);
    if (problems.length > 0) return { error: this.refusal(problems) };
    const parsed = CreateTaskBody.safeParse({
      title: draft.title,
      message: isVisible(draft.description) ? draft.description : draft.title,
      settings: {
        ...defaults,
        repos: draft.repos,
        managerModels: { ...defaults.managerModels, model: draft.model },
        merge: draft.merge,
        interventions: draft.interventions,
        autoMergeFinal: draft.autoMergeFinal,
        maxParallelRuns: draft.maxParallelRuns,
      },
    });
    if (parsed.success) return { body: parsed.data };
    return {
      error: this.refusal(
        parsed.error.issues.map((i) => ({
          field: i.path[0] === "settings" ? (SETTING_FIELDS[String(i.path[1])] ?? "repo") : i.path[0] === "title" ? "title" : "description",
          text: i.message,
        })),
      ),
    };
  }

  /**
   * The reply when `TaskService.create` refuses a body `CreateTaskBody` accepted: always for a repository, since the
   * schema has checked everything else the manager runs with.
   */
  refusedText(message: string): string {
    return this.refusal([{ field: "repo", text: message }]);
  }

  private refusal(problems: Problem[]): string {
    return ["⚠️ The task was not created. Your draft is kept.", "", ...problems.map(problemText), "", "Then send !create again."].join("\n");
  }

  // ---- Values --------------------------------------------------------------------------------------

  private change(draft: DraftState, field: Field, value: string): Change {
    const bad = (): Change => ({ error: `"${inline(value)}" is not a value of ${field}.\n${this.allowedText(field)}` });
    const word = value.toLowerCase();
    switch (field) {
      case "title":
        if (value.includes("\n")) return { error: "A title is one line. For more text use !set description <text>." };
        if (!isVisible(value)) return { error: `A title needs visible characters.\n${this.allowedText("title")}` };
        return value.length > TASK_TITLE_MAX ? { error: tooLong("title", value.length, TASK_TITLE_MAX) } : { set: { title: value } };
      case "description":
        return value.length > TASK_MESSAGE_MAX ? { error: tooLong("description", value.length, TASK_MESSAGE_MAX) } : { set: { description: value } };
      case "merge": {
        const merge = S.merge.safeParse(word);
        return merge.success ? { set: { merge: merge.data } } : bad();
      }
      case "answers":
        return word === "manager" ? { set: { interventions: "manager" } } : word === "me" ? { set: { interventions: "user" } } : bad();
      case "automerge":
        return word === "on" || word === "off" ? { set: { autoMergeFinal: word === "on" } } : bad();
      case "parallel": {
        const n = /^\d+$/.test(word) ? S.maxParallelRuns.safeParse(Number(word)) : undefined;
        return n?.success ? { set: { maxParallelRuns: n.data } } : bad();
      }
      case "repo":
        return this.changeRepos(draft, value);
      case "model":
        return this.changeModel(draft, value);
    }
  }

  private changeRepos(draft: DraftState, value: string): Change {
    const known = this.knownRepos();
    const list = draft.repoList ?? known.slice(0, DRAFT_LIST_MAX);
    const repos: TaskRepo[] = [];
    const words = value.split(/[\s,]+/).filter((w) => w !== "");
    if (words.length === 0) return { error: `Name at least one repository.\n${this.allowedText("repo")}` };
    if (words.length > TASK_REPOS_MAX) {
      return { error: `A task can have at most ${TASK_REPOS_MAX} repositories, not ${words.length}.\n${this.allowedText("repo")}` };
    }
    for (const word of words) {
      let repo: TaskRepo | undefined;
      if (/^\d+$/.test(word)) {
        repo = list[Number(word) - 1];
        if (!repo) {
          return {
            error: `The list has no number ${inline(word)}.\n\n${this.repoListText(known)}`,
            list: { repoList: known.slice(0, DRAFT_LIST_MAX) },
          };
        }
      } else {
        const [, prefix, name] = /^(?:(gitea|copy):)?([\s\S]*)$/i.exec(word)!;
        const kind = prefix?.toLowerCase();
        const parsed = TaskRepo.safeParse({
          host: kind === "gitea" ? "gitea" : "github",
          github: name,
          ...(kind === "copy" ? { copy: true } : {}),
        });
        if (!parsed.success) return { error: `"${inline(word)}" is not a repository.\n${this.allowedText("repo")}` };
        // A known repository keeps its local clone, however it is named.
        repo = known.find((r) => sameChoice(r, parsed.data)) ?? parsed.data;
      }
      const error = this.repoError(repo);
      if (error !== null) return { error: `${error}\n${this.allowedText("repo")}` };
      // Also a repository next to its own copy, which `TaskSettings` refuses too.
      const ref = taskRepoRef(repo);
      if (repos.some((r) => sameRepo(taskRepoRef(r), ref))) {
        return { error: `${inline(repo.github)} is named more than once. A repository and its private copy count as one.\n${this.allowedText("repo")}` };
      }
      repos.push(repo);
    }
    return { set: { repos } };
  }

  private changeModel(draft: DraftState, value: string): Change {
    const ids = this.modelIds();
    if (ids.includes(value)) return { set: { model: value } };
    const refuse = (why: string, shown: string[]): Change => ({
      error: `${why}\n\n${this.modelListText(draft, shown)}`,
      list: { modelList: shown.slice(0, DRAFT_LIST_MAX) },
    });
    const noModels = "No online runner lists models right now";
    if (/^\d+$/.test(value)) {
      const list = draft.modelList ?? ids.slice(0, DRAFT_LIST_MAX);
      const id = list[Number(value) - 1];
      if (id !== undefined && (ids.length === 0 || ids.includes(id))) return { set: { model: id } };
      if (ids.length === 0) return { error: `${noModels}, so there is no number ${inline(value)}. Send the exact id of a model.` };
      return refuse(id === undefined ? `The list has no number ${inline(value)}.` : `No online runner offers ${inline(id)} anymore.`, ids);
    }
    if (ids.length === 0) {
      if (/\s/.test(value) || value.length > NAME_SHOWN) return { error: `${noModels}, and "${inline(value)}" is not a model id. Send the exact id.` };
      return { set: { model: value } };
    }
    const needle = value.toLowerCase();
    const same = ids.filter((id) => id.toLowerCase() === needle);
    const matches = same.length === 1 ? same : ids.filter((id) => id.toLowerCase().includes(needle));
    if (matches.length === 1) return { set: { model: matches[0]! } };
    return matches.length === 0
      ? refuse(`No online runner offers a model like "${inline(value)}".`, ids)
      : refuse(`"${inline(value)}" fits several models.`, matches);
  }

  /** Repositories of `matrix.taskSettings`, then of the tasks (newest first), that a new task can use; the first of the same ones wins. */
  private knownRepos(): TaskRepo[] {
    const known: TaskRepo[] = [];
    const add = (entry: TaskRepo): void => {
      const repo = reusable(entry);
      if (this.repoError(repo) === null && !known.some((r) => sameChoice(r, repo))) known.push(repo);
    };
    this.defaults?.repos.forEach(add);
    for (const task of this.deps.tasks.list(true)) {
      for (const repo of task.settings.repos) {
        // A finished copy can also be listed without `upstream`; it is still the work of another task.
        if (repo.upstream !== undefined || repo.host !== "gitea" || !isCopyRepoName(repo.github)) add(repo);
      }
    }
    return known;
  }

  /** Why this server cannot use `repo`, or null. */
  private repoError(repo: TaskRepo): string | null {
    const { gitea } = this.deps.config;
    if (!gitea) return repo.copy || repo.host === "gitea" ? `${repoName(repo)}: ${GITEA_NOT_CONFIGURED}.` : null;
    // Shortened, since the error quotes it; the organization is at its start.
    const error = repo.host === "gitea" ? giteaRepoError(gitea, inline(repo.github)) : null;
    return error === null ? null : `${error}.`;
  }

  /** Ids of the models online runners offer, sorted. */
  private modelIds(): string[] {
    return currentCatalog(this.deps).models.map((m) => m.id);
  }

  private problems(draft: DraftState): Problem[] {
    const problems: Problem[] = draft.title.trim() === "" ? [{ field: "title", text: "missing. Send it as your next message." }] : [];
    for (const repo of draft.repos) {
      const text = this.repoError(repo);
      if (text !== null) problems.push({ field: "repo", text });
    }
    return problems;
  }

  // ---- Texts ---------------------------------------------------------------------------------------

  /** The whole draft; `help`: with the allowed values of every field. */
  private card(draft: DraftState, boundTitle: string | undefined, help = false): string {
    const lines = ["📝 Draft of a new task", "Nothing is created yet.", ""];
    for (const field of FIELDS) {
      lines.push(this.fieldText(draft, field));
      if (help) lines.push(this.allowedText(field), "");
    }
    if (!help) lines.push("", "Change it:", "!set <field> <value>", "!set – all fields with their allowed values", "!set repo, !set model – lists to choose from");
    if (!help) lines.push("");
    lines.push("Plain text sent here goes into the draft, not to a manager.");
    if (boundTitle !== undefined) lines.push(`This room follows "${inline(boundTitle)}"; !create moves it to the new task.`);
    lines.push("", ...this.nextSteps(draft));
    return lines.join("\n");
  }

  private nextSteps(draft: DraftState): string[] {
    const problems = this.problems(draft);
    return [
      ...(problems.length === 0 ? ["✅ Ready to create."] : problems.map(problemText)),
      "!create – create the task",
      "!discard – drop the draft",
    ];
  }

  /** A field with its current value in plain words. */
  private fieldText(draft: DraftState, field: Field): string {
    switch (field) {
      case "title":
        return `Title: ${draft.title === "" ? "missing" : inline(draft.title, TASK_TITLE_MAX)}`;
      case "description": {
        const { length } = draft.description;
        if (!isVisible(draft.description)) return "Description: none – the title becomes the first message to the manager";
        const cut = length > DESCRIPTION_SHOWN ? ` (${length} characters)` : "";
        return `Description: ${inline(draft.description, DESCRIPTION_SHOWN)}${cut}`;
      }
      case "repo": {
        const [first, ...more] = draft.repos.map(repoText);
        if (more.length === 0) return `Repo: ${first}`;
        return ["Repo:", `• ${first} (the manager reads this one)`, ...more.map((r) => `• ${r}`)].join("\n");
      }
      case "model": {
        const models = this.modelIds();
        const note =
          models.length === 0
            ? "not checked, no online runner lists models"
            : models.includes(draft.model)
              ? "the manager's main model"
              : "no online runner offers it right now";
        const others = this.defaults?.managerModels;
        const roles = [...(others?.smolModel === undefined ? [] : [["smol", others.smolModel]]), ...Object.entries(others?.modelRoles ?? {})];
        return [`Model: ${inline(draft.model)} – ${note}`, ...roles.map(([role, id]) => `• ${role}: ${inline(id!)} (from the server config)`)].join("\n");
      }
      case "merge":
        return `Merge: ${draft.merge} – ${MERGE_WORDS[draft.merge]}${draft.merge === "direct" && draft.repos.some((r) => r.copy) ? "; private copies still use one branch" : ""}`;
      case "answers":
        return draft.interventions === "manager"
          ? "Answers: manager – it answers the questions and permission requests of its runs"
          : "Answers: me – you answer the questions and permission requests of the runs";
      case "automerge":
        return draft.autoMergeFinal
          ? `Automerge: on – the manager may merge into the default branch${draft.repos.some((r) => r.copy) ? ", except in private copies" : ""}`
          : "Automerge: off – you merge into the default branch yourself";
      case "parallel":
        return `Parallel: ${draft.maxParallelRuns} – at most ${draft.maxParallelRuns} ${draft.maxParallelRuns === 1 ? "run" : "runs"} at the same time`;
    }
  }

  private allowedText(field: Field): string {
    switch (field) {
      case "title":
        return `!set title <text> – one line, up to ${TASK_TITLE_MAX} characters`;
      case "description":
        return `!set description <text> – replaces it, up to ${TASK_MESSAGE_MAX} characters`;
      case "repo": {
        const { gitea } = this.deps.config;
        return [
          "!set repo – shows a numbered list",
          `!set repo <1 to ${TASK_REPOS_MAX} of them> – numbers from the list, or:`,
          "• owner/name – on GitHub",
          ...(gitea ? [`• gitea:${gitea.org}/name – on Gitea`, "• copy:owner/name – private Gitea copy of a public GitHub repository"] : []),
        ].join("\n");
      }
      case "model":
        return "!set model – shows a numbered list\n!set model <number, id or unique part of the id>";
      case "merge":
        return ["!set merge <value>", ...S.merge.unwrap().options.map((m) => `• ${m} – ${MERGE_WORDS[m]}`)].join("\n");
      case "answers":
        return "!set answers <value>\n• manager – the manager answers its runs\n• me – you answer them";
      case "automerge":
        return "!set automerge <value>\n• on – the manager may merge into the default branch\n• off – you do that yourself";
      case "parallel":
        return "!set parallel <number> – 1 to 20";
    }
  }

  private repoListText(known: TaskRepo[]): string {
    if (known.length === 0) return `No repositories are known yet.\n${this.allowedText("repo")}`;
    const shown = known.slice(0, DRAFT_LIST_MAX);
    return [
      "Known repositories:",
      ...shown.map((r, i) => `${i + 1}. ${repoText(r)}`),
      ...(known.length > shown.length ? [`… and ${known.length - shown.length} more; choose those by name, like owner/name.`] : []),
      "",
      `Choose with ${shown.length > 1 ? "!set repo 1 or !set repo 1 2" : "!set repo 1"}.`,
      this.allowedText("repo"),
    ].join("\n");
  }

  private modelListText(draft: DraftState, ids: string[]): string {
    if (ids.length === 0) {
      return `${this.fieldText(draft, "model")}\n\nNo online runner lists models right now.\nYou can still send !set model <exact id>; it is not checked then.`;
    }
    const shown = ids.slice(0, DRAFT_LIST_MAX);
    return [
      "Models:",
      ...shown.map((id, i) => `${i + 1}. ${inline(id)}${id === draft.model ? " (current)" : ""}`),
      ...(ids.length > shown.length ? [`… and ${ids.length - shown.length} more; !set model <part of the id> finds them.`] : []),
      "",
      "Choose with !set model <number, id or unique part of the id>.",
    ].join("\n");
  }
}

function problemText(p: Problem): string {
  return `⚠️ ${p.field}: ${inline(p.text, 500)}\nTo fix: ${FIX[p.field]}`;
}

function parseDraft(value: string): DraftState | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return undefined;
  }
  const draft = DraftState.safeParse(raw);
  return draft.success && Date.now() - draft.data.updatedAt < DRAFT_TTL_MS ? draft.data : undefined;
}
