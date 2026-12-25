// Drafts of new tasks in Matrix rooms: `!new` opens one, `!set` and plain text fill it, `!create` turns it into a task.
// A room has at most one. It lives in `matrix_state`, so it survives a restart, and every change commits together with
// the record of the event that made it (`record`), so a redelivered event changes nothing twice. Replies are `RichText`
// built with the helpers of the listings (`matrix-view.ts`): prose goes through `safe`; values and commands the user may
// copy are code, which shows them unchanged.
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
import { PASSWORD_USER_ID } from "./auth/session";
import type { ServerConfig } from "./config";
import { schema, type Tx } from "./db";
import type { AppDeps } from "./deps";
import { GITEA_NOT_CONFIGURED, giteaRepoError, isCopyRepoName } from "./gitea/workspace";
import { safeSlice } from "./github/sanitize";
import type { Block, Line, RichText, Span } from "./matrix-format";
import { clip, code, line, plural, safe } from "./matrix-view";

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
const PROBLEM_SHOWN = 500;

export const NO_TASK_SETTINGS = "Tasks cannot be created from Matrix: the server config sets no matrix.taskSettings.";
const NO_DRAFT = line("No draft is open in this room (one is dropped after 24 hours without a change). Send ", code("!new [title]"), " to open one.");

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
type Problem = { field: Field; text: Line };
/** A new value, or why it was refused: the reason, more lines below it and the numbered `list` the refusal shows. */
type Change = { set: Partial<DraftState> } | { error: Line; more?: Block; list?: { text: RichText; state: Partial<DraftState> } };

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

/** The owner of a task created from Matrix. */
export function matrixTaskOwner(config: ServerConfig): string | null {
  // Runners take only their owner's runs. Password login has a single user, so the task is theirs and runs on the
  // same runners as their web tasks; otherwise a Matrix user maps to no account and the task has no owner.
  return config.auth.mode === "password" ? PASSWORD_USER_ID : null;
}

/** Arbitrary text quoted in a sentence. */
const quoted = (text: string): string => `"${safe(text, NAME_SHOWN)}"`;
/** A name as commands take it. */
const nameCode = (name: string): Span => code(clip(name, NAME_SHOWN));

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
function repoText(repo: TaskRepo): Line {
  if (repo.copy) return [repoName(repo), " – private copy on Gitea, GitHub is never written to"];
  if (repo.host === "gitea") return [repoName(repo), " – on Gitea"];
  return [repoName(repo), " – GitHub, ", ...(repo.localPath === undefined ? ["cloned by the runner"] : ["local clone ", nameCode(repo.localPath)])];
}

/** `repo` as `!set repo` takes it, shortened for a reply. */
function repoName(repo: TaskRepo): Span {
  return code(`${repo.copy ? "copy:" : repo.host === "gitea" ? "gitea:" : ""}${clip(repo.github, NAME_SHOWN)}`);
}

/** What a task was created with, for its confirmation. */
export function createdWith(settings: TaskSettings): Block {
  const label = settings.repos.length === 1 ? "Repository" : "Repositories";
  return [
    [`${label}: `, ...settings.repos.flatMap((repo, i) => (i === 0 ? [repoName(repo)] : [", ", repoName(repo)]))],
    ["Model: ", nameCode(settings.managerModels.model)],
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
    const draft = row && parseDraft(row.value);
    return draft && this.withUsableClones(draft);
  }

  /**
   * `draft` without local clones a new task may not use (anymore): whose they are is only checked when a repository is
   * chosen or listed, and a stored draft may be older than the rule or the auth mode. Such a repository gets the clone
   * `knownRepos` has for it now, if any; one that is still usable stays, also when a newer task has another.
   */
  private withUsableClones(draft: DraftState): DraftState {
    if (![...draft.repos, ...(draft.repoList ?? [])].some((r) => r.localPath !== undefined)) return draft;
    const owner = matrixTaskOwner(this.deps.config);
    const own = this.deps.tasks.list(true).filter((t) => t.createdBy === owner);
    const usable = [...(this.defaults?.repos ?? []), ...own.flatMap((t) => t.settings.repos)];
    const known = this.knownRepos();
    const check = (repo: TaskRepo): TaskRepo => {
      const { localPath, ...named } = repo;
      if (localPath === undefined || usable.some((r) => r.localPath === localPath && sameChoice(r, repo))) return repo;
      return known.find((r) => sameChoice(r, repo)) ?? named;
    };
    return { ...draft, repos: draft.repos.map(check), ...(draft.repoList ? { repoList: draft.repoList.map(check) } : {}) };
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
  open(roomId: string, text: string, boundTitle: string | undefined, record: (tx: Tx) => void): RichText {
    const defaults = this.defaults;
    if (!defaults) return line(NO_TASK_SETTINGS);
    const existing = this.get(roomId);
    if (existing) {
      return [
        [
          ["⚠️ A draft is already open here, so no new one was started."],
          ...(text === "" ? [] : [["The text you sent with ", code("!new"), " was not used."]]),
          ["To start over, send ", code("!discard"), " and then ", code("!new"), " again."],
        ],
        ...this.card(existing, boundTitle),
      ];
    }
    const { title, rest } = splitText(text);
    if (rest.length > TASK_MESSAGE_MAX) return line(`No draft was opened. ${tooLong("description", rest.length, TASK_MESSAGE_MAX)}`);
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
  addText(roomId: string, text: string, boundTitle: string | undefined, record: (tx: Tx) => void): RichText | null {
    const draft = this.get(roomId);
    if (!draft) return null;
    const notSent = boundTitle === undefined ? "It was not sent to a manager." : `It was not sent to the manager of ${quoted(boundTitle)}.`;
    if (!isVisible(text)) {
      return [[["⚠️ A draft is open here, but your text has no visible characters."], [`The draft is unchanged. ${notSent}`]]];
    }
    const { title, rest } = draft.title === "" ? splitText(text) : { title: draft.title, rest: text };
    const description = [draft.description, rest].filter((s) => s !== "").join("\n\n");
    if (description.length > TASK_MESSAGE_MAX) {
      return [
        [
          ["⚠️ A draft is open here, but your text does not fit into it."],
          [tooLong("description", description.length, TASK_MESSAGE_MAX)],
          [`The draft is unchanged. ${notSent}`],
        ],
      ];
    }
    const next = { ...draft, title, description, updatedAt: Date.now() };
    this.save(roomId, next, record);
    const parts = [...(draft.title === "" ? ["title"] : []), ...(rest === "" ? [] : ["description"])];
    return [
      [[`📝 Your text went to the draft: ${parts.join(" and ")}.`], [notSent]],
      [...this.fieldText(next, "title"), ...this.fieldText(next, "description")],
      this.nextSteps(next),
    ];
  }

  /** `!set [field] [value]`. */
  set(roomId: string, arg: string, boundTitle: string | undefined, record: (tx: Tx) => void): RichText {
    if (!this.defaults) return line(NO_TASK_SETTINGS);
    const draft = this.get(roomId);
    if (!draft) return NO_DRAFT;
    if (arg === "") return this.card(draft, boundTitle, true);
    const [, name, value] = /^(\S+)\s*([\s\S]*)$/.exec(arg)!;
    const field = FIELDS.find((f) => f === name!.toLowerCase());
    if (!field) return [[[`The draft has no field ${quoted(name!)}.`], [`Fields: ${FIELDS.join(", ")}`]]];
    if (value === "") {
      if (field !== "repo" && field !== "model") return [this.fieldText(draft, field), this.allowedText(field)];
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
      if (change.list) this.save(roomId, { ...draft, ...change.list.state }, record);
      return [[["⚠️ Not changed. ", ...change.error], ...(change.more ?? [])], ...(change.list?.text ?? [])];
    }
    const next = { ...draft, ...change.set, updatedAt: Date.now() };
    this.save(roomId, next, record);
    return [[["📝 Draft changed."]], this.fieldText(next, field), this.nextSteps(next)];
  }

  /** `!discard`. */
  discard(roomId: string, record: (tx: Tx) => void): RichText {
    if (!this.defaults) return line(NO_TASK_SETTINGS);
    const draft = this.get(roomId);
    if (!draft) return NO_DRAFT;
    this.deps.db.transaction((tx) => {
      this.remove(tx, roomId);
      record(tx);
    });
    return line(`🗑️ Draft discarded${draft.title === "" ? "" : `: ${quoted(draft.title)}`}. No task was created.`);
  }

  /** `!create [arg]`: the task to create, or why it cannot be. The caller removes the draft in the transaction that stores the task. */
  taskBody(roomId: string, arg: string): { body: CreateTaskBody } | { error: RichText } {
    const defaults = this.defaults;
    if (!defaults) return { error: line(NO_TASK_SETTINGS) };
    const draft = this.get(roomId);
    if (!draft) return { error: NO_DRAFT };
    if (arg !== "") {
      return {
        error: line(code("!create"), " takes no text, so nothing was created. Add the text to the draft first, then send only ", code("!create"), "."),
      };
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
          text: [safe(i.message, PROBLEM_SHOWN)],
        })),
      ),
    };
  }

  /**
   * The reply when `TaskService.create` refuses a body `CreateTaskBody` accepted: always for a repository, since the
   * schema has checked everything else the manager runs with.
   */
  refusedText(message: string): RichText {
    return this.refusal([{ field: "repo", text: [safe(message, PROBLEM_SHOWN)] }]);
  }

  private refusal(problems: Problem[]): RichText {
    return [[["⚠️ The task was not created. Your draft is kept."]], problems.flatMap(problemText), [["Then send ", code("!create"), " again."]]];
  }

  // ---- Values --------------------------------------------------------------------------------------

  private change(draft: DraftState, field: Field, value: string): Change {
    const bad = (): Change => ({ error: [`${quoted(value)} is not a value of ${field}.`], more: this.allowedText(field) });
    const word = value.toLowerCase();
    switch (field) {
      case "title":
        if (value.includes("\n")) return { error: ["A title is one line. For more text use ", code(FIX.description), "."] };
        if (!isVisible(value)) return { error: ["A title needs visible characters."], more: this.allowedText("title") };
        return value.length > TASK_TITLE_MAX ? { error: [tooLong("title", value.length, TASK_TITLE_MAX)] } : { set: { title: value } };
      case "description":
        return value.length > TASK_MESSAGE_MAX ? { error: [tooLong("description", value.length, TASK_MESSAGE_MAX)] } : { set: { description: value } };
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
    const refuse = (...why: Line): Change => ({ error: why, more: this.allowedText("repo") });
    const words = value.split(/[\s,]+/).filter((w) => w !== "");
    if (words.length === 0) return refuse("Name at least one repository.");
    if (words.length > TASK_REPOS_MAX) return refuse(`A task can have at most ${TASK_REPOS_MAX} repositories, not ${words.length}.`);
    for (const word of words) {
      let repo: TaskRepo | undefined;
      if (/^\d+$/.test(word)) {
        repo = list[Number(word) - 1];
        if (!repo) {
          return {
            error: [`The list has no number ${safe(word, NAME_SHOWN)}.`],
            list: { text: this.repoListText(known), state: { repoList: known.slice(0, DRAFT_LIST_MAX) } },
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
        if (!parsed.success) return refuse(`${quoted(word)} is not a repository.`);
        // A known repository keeps its local clone, however it is named.
        repo = known.find((r) => sameChoice(r, parsed.data)) ?? parsed.data;
      }
      const error = this.repoError(repo);
      if (error !== null) return refuse(...error);
      // Also a repository next to its own copy, which `TaskSettings` refuses too.
      const ref = taskRepoRef(repo);
      if (repos.some((r) => sameRepo(taskRepoRef(r), ref))) {
        return refuse(nameCode(repo.github), " is named more than once. A repository and its private copy count as one.");
      }
      repos.push(repo);
    }
    return { set: { repos } };
  }

  private changeModel(draft: DraftState, value: string): Change {
    const ids = this.modelIds();
    if (ids.includes(value)) return { set: { model: value } };
    const refuse = (why: Line, shown: string[]): Change => ({
      error: why,
      list: { text: this.modelListText(draft, shown), state: { modelList: shown.slice(0, DRAFT_LIST_MAX) } },
    });
    const noModels = "No online runner lists models right now";
    if (/^\d+$/.test(value)) {
      const list = draft.modelList ?? ids.slice(0, DRAFT_LIST_MAX);
      const id = list[Number(value) - 1];
      if (id !== undefined && (ids.length === 0 || ids.includes(id))) return { set: { model: id } };
      if (ids.length === 0) return { error: [`${noModels}, so there is no number ${safe(value, NAME_SHOWN)}. Send the exact id of a model.`] };
      return refuse(id === undefined ? [`The list has no number ${safe(value, NAME_SHOWN)}.`] : ["No online runner offers ", nameCode(id), " anymore."], ids);
    }
    if (ids.length === 0) {
      if (/\s/.test(value) || value.length > NAME_SHOWN) return { error: [`${noModels}, and ${quoted(value)} is not a model id. Send the exact id.`] };
      return { set: { model: value } };
    }
    const needle = value.toLowerCase();
    const same = ids.filter((id) => id.toLowerCase() === needle);
    const matches = same.length === 1 ? same : ids.filter((id) => id.toLowerCase().includes(needle));
    if (matches.length === 1) return { set: { model: matches[0]! } };
    return matches.length === 0
      ? refuse([`No online runner offers a model like ${quoted(value)}.`], ids)
      : refuse([`${quoted(value)} fits several models.`], matches);
  }

  /**
   * Repositories of `matrix.taskSettings`, then of the tasks (newest first), that a new task can use; the first of the
   * same ones wins. A local clone is only taken over from tasks with the owner the new task gets, also from an older one
   * than the task that listed the repository first.
   */
  private knownRepos(): TaskRepo[] {
    const known: TaskRepo[] = [];
    for (const entry of this.defaults?.repos ?? []) {
      const repo = reusable(entry);
      if (this.repoError(repo) === null && !known.some((r) => sameChoice(r, repo))) known.push(repo);
    }
    const configured = known.length;
    const owner = matrixTaskOwner(this.deps.config);
    for (const task of this.deps.tasks.list(true)) {
      for (const entry of task.settings.repos) {
        // A finished copy can also be listed without `upstream`; it is still the work of another task.
        if (entry.upstream === undefined && entry.host === "gitea" && isCopyRepoName(entry.github)) continue;
        const { localPath, ...repo } = reusable(entry);
        if (this.repoError(repo) !== null) continue;
        const usable: TaskRepo = localPath === undefined || task.createdBy !== owner ? repo : { ...repo, localPath };
        const at = known.findIndex((r) => sameChoice(r, repo));
        if (at < 0) known.push(usable);
        else if (at >= configured && known[at]!.localPath === undefined) known[at] = usable;
      }
    }
    return known;
  }

  /** Why this server cannot use `repo`, or null. */
  private repoError(repo: TaskRepo): Line | null {
    const { gitea } = this.deps.config;
    if (!gitea) return repo.copy || repo.host === "gitea" ? [repoName(repo), `: ${GITEA_NOT_CONFIGURED}.`] : null;
    // Shortened, since the error quotes it; the organization is at its start.
    const error = repo.host === "gitea" ? giteaRepoError(gitea, clip(repo.github, NAME_SHOWN)) : null;
    return error === null ? null : [safe(`${error}.`, PROBLEM_SHOWN)];
  }

  /** Ids of the models online runners offer, sorted. */
  private modelIds(): string[] {
    return currentCatalog(this.deps).models.map((m) => m.id);
  }

  private problems(draft: DraftState): Problem[] {
    const problems: Problem[] = draft.title.trim() === "" ? [{ field: "title", text: ["missing. Send it as your next message."] }] : [];
    for (const repo of draft.repos) {
      const text = this.repoError(repo);
      if (text !== null) problems.push({ field: "repo", text });
    }
    return problems;
  }

  // ---- Texts ---------------------------------------------------------------------------------------

  /** The whole draft; `help`: with the allowed values of every field. */
  private card(draft: DraftState, boundTitle: string | undefined, help = false): RichText {
    const text: RichText = [[["📝 Draft of a new task"], ["Nothing is created yet."]]];
    if (help) text.push(...FIELDS.map((field) => [...this.fieldText(draft, field), ...this.allowedText(field)]));
    else {
      text.push(
        FIELDS.flatMap((field) => this.fieldText(draft, field)),
        [
          ["Change it:"],
          [code("!set <field> <value>")],
          [code("!set"), " – all fields with their allowed values"],
          [code("!set repo"), ", ", code("!set model"), " – lists to choose from"],
        ],
      );
    }
    const where: Block = [["Plain text sent here goes into the draft, not to a manager."]];
    if (boundTitle !== undefined) where.push([`This room follows ${quoted(boundTitle)}; `, code("!create"), " moves it to the new task."]);
    text.push(where, this.nextSteps(draft));
    return text;
  }

  private nextSteps(draft: DraftState): Block {
    const problems = this.problems(draft);
    return [
      ...(problems.length === 0 ? [["✅ Ready to create."]] : problems.flatMap(problemText)),
      [code("!create"), " – create the task"],
      [code("!discard"), " – drop the draft"],
    ];
  }

  /** A field with its current value in plain words. */
  private fieldText(draft: DraftState, field: Field): Block {
    switch (field) {
      case "title":
        return [[`Title: ${draft.title === "" ? "missing" : safe(draft.title, TASK_TITLE_MAX)}`]];
      case "description": {
        const { length } = draft.description;
        if (!isVisible(draft.description)) return [["Description: none – the title becomes the first message to the manager"]];
        const cut = length > DESCRIPTION_SHOWN ? ` (${length} characters)` : "";
        return [[`Description: ${safe(draft.description, DESCRIPTION_SHOWN)}${cut}`]];
      }
      case "repo": {
        const [first, ...more] = draft.repos.map(repoText);
        if (more.length === 0) return [["Repo: ", ...first!]];
        return [["Repo:"], ["• ", ...first!, " (the manager reads this one)"], ...more.map((r): Line => ["• ", ...r])];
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
        return [
          ["Model: ", nameCode(draft.model), ` – ${note}`],
          ...roles.map(([role, id]): Line => [`• ${safe(role!)}: `, nameCode(id!), " (from the server config)"]),
        ];
      }
      case "merge":
        return [
          [`Merge: ${draft.merge} – ${MERGE_WORDS[draft.merge]}${draft.merge === "direct" && draft.repos.some((r) => r.copy) ? "; private copies still use one branch" : ""}`],
        ];
      case "answers":
        return [
          [
            draft.interventions === "manager"
              ? "Answers: manager – it answers the questions and permission requests of its runs"
              : "Answers: me – you answer the questions and permission requests of the runs",
          ],
        ];
      case "automerge":
        return [
          [
            draft.autoMergeFinal
              ? `Automerge: on – the manager may merge into the default branch${draft.repos.some((r) => r.copy) ? ", except in private copies" : ""}`
              : "Automerge: off – you merge into the default branch yourself",
          ],
        ];
      case "parallel":
        return [[`Parallel: ${draft.maxParallelRuns} – at most ${plural(draft.maxParallelRuns, "run")} at the same time`]];
    }
  }

  private allowedText(field: Field): Block {
    switch (field) {
      case "title":
        return [[code(FIX.title), ` – one line, up to ${TASK_TITLE_MAX} characters`]];
      case "description":
        return [[code(FIX.description), ` – replaces it, up to ${TASK_MESSAGE_MAX} characters`]];
      case "repo": {
        const { gitea } = this.deps.config;
        return [
          [code("!set repo"), " – shows a numbered list"],
          [code(`!set repo <1 to ${TASK_REPOS_MAX} of them>`), " – numbers from the list, or:"],
          ["• ", code("owner/name"), " – on GitHub"],
          ...(gitea
            ? [
                ["• ", code(`gitea:${gitea.org}/name`), " – on Gitea"],
                ["• ", code("copy:owner/name"), " – private Gitea copy of a public GitHub repository"],
              ]
            : []),
        ];
      }
      case "model":
        return [[code("!set model"), " – shows a numbered list"], [code("!set model <number, id or unique part of the id>")]];
      case "merge":
        return [[code(FIX.merge)], ...S.merge.unwrap().options.map((m): Line => [`• ${m} – ${MERGE_WORDS[m]}`])];
      case "answers":
        return [[code(FIX.answers)], ["• manager – the manager answers its runs"], ["• me – you answer them"]];
      case "automerge":
        return [[code(FIX.automerge)], ["• on – the manager may merge into the default branch"], ["• off – you do that yourself"]];
      case "parallel":
        return [[code(FIX.parallel), " – 1 to 20"]];
    }
  }

  private repoListText(known: TaskRepo[]): RichText {
    if (known.length === 0) return [[["No repositories are known yet."], ...this.allowedText("repo")]];
    const shown = known.slice(0, DRAFT_LIST_MAX);
    return [
      [
        ["Known repositories:"],
        ...shown.map((r, i): Line => [`${i + 1}. `, ...repoText(r)]),
        ...(known.length > shown.length ? [[`… and ${known.length - shown.length} more; choose those by name, like `, code("owner/name"), "."]] : []),
      ],
      [
        ["Choose with ", code("!set repo 1"), ...(shown.length > 1 ? [" or ", code("!set repo 1 2")] : []), "."],
        ...this.allowedText("repo"),
      ],
    ];
  }

  private modelListText(draft: DraftState, ids: string[]): RichText {
    if (ids.length === 0) {
      return [
        this.fieldText(draft, "model"),
        [["No online runner lists models right now."], ["You can still send ", code("!set model <exact id>"), "; it is not checked then."]],
      ];
    }
    const shown = ids.slice(0, DRAFT_LIST_MAX);
    return [
      [
        ["Models:"],
        ...shown.map((id, i): Line => [`${i + 1}. `, nameCode(id), id === draft.model ? " (current)" : ""]),
        ...(ids.length > shown.length ? [[`… and ${ids.length - shown.length} more; `, code("!set model <part of the id>"), " finds them."]] : []),
      ],
      [["Choose with ", code("!set model <number, id or unique part of the id>"), "."]],
    ];
  }
}

function problemText(p: Problem): Block {
  return [
    [`⚠️ ${p.field}: `, ...p.text],
    ["To fix: ", code(FIX[p.field])],
  ];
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
