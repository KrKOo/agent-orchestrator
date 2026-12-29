// Drafts of new tasks in Matrix rooms: `!new` opens one and the bot asks for its fields one at a time, plain text is the
// answer to the open question, a review of all fields follows the last one, and `!create` turns the draft into a task.
// A room has at most one. It lives in `matrix_state` with its open question, so it survives a restart, and every change
// (also moving to another question) commits together with the record of the event that made it (`record`), so a
// redelivered event changes nothing twice and never answers a second question. Replies are `RichText` built with the
// helpers of the listings (`matrix-view.ts`): prose goes through `safe`; values and commands the user may copy are code,
// which shows them unchanged.
import {
  allowedModelsForPurpose,
  copyUpstream,
  CreateTaskBody,
  MODEL_PURPOSES,
  type ModelGuidanceList,
  type ModelGuidanceEntry,
  type ModelProfileRow,
  sameRepo,
  sharedPoolChoices,
  TASK_MESSAGE_MAX,
  TASK_REPOS_MAX,
  TASK_TITLE_MAX,
  taskModelsOf,
  TaskRepo,
  taskRepoRef,
  TaskSettings,
} from "@orch/protocol";
import { eq, like } from "drizzle-orm";
import { z } from "zod";
import { PASSWORD_USER_ID } from "./auth/session";
import type { ServerConfig } from "./config";
import { schema, type Tx } from "./db";
import type { AppDeps } from "./deps";
import { GITEA_NOT_CONFIGURED, giteaRepoError, isCopyRepoName } from "./gitea/workspace";
import { safeSlice } from "./github/sanitize";
import type { Block, Line, RichText, Span } from "./matrix-format";
import { clip, code, line, plural, safe } from "./matrix-view";
import { getModelGuidance } from "./model-guidance-ops";
import { listModelProfiles } from "./model-profile-ops";
import { currentCatalog } from "./runner-ops";

const { matrixState } = schema;

/** `matrix_state` keys `draft:<room id>`. */
const DRAFT_KEY_PREFIX = "draft:";
/** A draft is dropped this long after its last change. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Most repositories, models or profiles one reply lists. */
export const DRAFT_LIST_MAX = 30;
/** Characters of a description, and of a name or a quoted value, that a reply shows. */
const DESCRIPTION_SHOWN = 300;
const NAME_SHOWN = 200;
const PROBLEM_SHOWN = 500;
/** Characters of model ids one list shows, besides `DRAFT_LIST_MAX` entries, so a line stays well within message limits. */
const ID_LIST_SHOWN = 400;

export const NO_TASK_SETTINGS = "Tasks cannot be created from Matrix: the server config sets no matrix.taskSettings.";
const NO_DRAFT = line("No draft is open in this room (one is dropped after 24 hours without a change). Send ", code("!new [title]"), " to open one.");

/** What a draft asks for, in this order. */
const FIELDS = ["title", "description", "repo", "model", "merge", "answers", "automerge", "parallel"] as const;
type Field = (typeof FIELDS)[number];
/** What the room's next plain text answers. */
type Question = Field | "review";

const S = TaskSettings.shape;
/**
 * What the user can choose. All other settings come from `matrix.taskSettings` when the task is created, so a draft
 * never outlives a change of, for example, the allowed network modes.
 */
const StoredDraft = z.object({
  /** Empty while missing. */
  title: z.string().max(TASK_TITLE_MAX),
  description: z.string().max(TASK_MESSAGE_MAX),
  repos: S.repos,
  /** The single model; not used while `profile` is set. */
  model: z.string().min(1),
  /**
   * The chosen model profile; `!create` reads it as stored then, the name is for saying that it was deleted. Without
   * it the draft has a single model: there was no profile, or the draft was stored before drafts knew them.
   */
  profile: z.object({ id: z.string(), name: z.string() }).optional(),
  merge: S.merge,
  interventions: S.interventions,
  autoMergeFinal: S.autoMergeFinal,
  maxParallelRuns: S.maxParallelRuns,
  /** The lists as last shown: the numbers the user sends mean those entries, whatever changed since. */
  repoList: z.array(TaskRepo).optional(),
  modelList: z.array(z.string()).optional(),
  /** Ids of the profiles last shown; only one of this and `modelList` is that of the last model question. */
  profileList: z.array(z.string()).optional(),
  question: z.enum([...FIELDS, "review"]).optional(),
  /** The open question was asked on its own: the review follows it, not the next question. */
  toReview: z.boolean().default(false),
  updatedAt: z.number(),
});
// Drafts stored before there were questions go on at the review. Their rooms were told to send a missing title next.
const DraftState = StoredDraft.transform(({ question, toReview, ...draft }) => ({
  ...draft,
  question: question ?? ((draft.title === "" ? "title" : "review") satisfies Question),
  toReview: question === undefined || toReview,
}));
type DraftState = z.infer<typeof DraftState>;

type Problem = { field: Field; text: Line };
/** What the repeated model question lists instead of all. */
type Narrowed = { models?: string[]; profiles?: ModelProfileRow[] };
/** A new value, or why it was refused. */
type Change = { set: Partial<DraftState> } | ({ error: Line } & Narrowed);

const MERGE_WORDS: Record<TaskSettings["merge"], string> = {
  auto: "the manager picks for each run",
  integration: "work is collected on one branch, then one final pull request",
  direct: "each pull request goes straight to the default branch",
};
/** What the user picks by number or word; `is`: whether the draft has it. */
type Choice = { word: string; text: string; set: Partial<DraftState>; is: (draft: DraftState) => boolean };
const CHOICES: Record<"merge" | "answers" | "automerge", Choice[]> = {
  merge: S.merge.unwrap().options.map((merge) => ({ word: merge, text: MERGE_WORDS[merge], set: { merge }, is: (d) => d.merge === merge })),
  answers: [
    { word: "manager", text: "the manager answers its runs", set: { interventions: "manager" }, is: (d) => d.interventions === "manager" },
    { word: "me", text: "you answer them", set: { interventions: "user" }, is: (d) => d.interventions === "user" },
  ],
  automerge: [
    { word: "on", text: "the manager may merge into the default branch", set: { autoMergeFinal: true }, is: (d) => d.autoMergeFinal },
    { word: "off", text: "you do that yourself", set: { autoMergeFinal: false }, is: (d) => !d.autoMergeFinal },
  ],
};
const MEANING: Record<Field, string> = {
  title: "What the task is called, in one line.",
  description: "What the manager should do; it is its first message. Optional, and may have many lines.",
  repo: "The repositories the task may work on. The manager reads the first one.",
  model: "The AI model the manager works with.",
  merge: "How finished work gets into the default branch.",
  answers: "Who answers the questions and permission requests of the runs.",
  automerge: "Whether the manager may merge the finished work into the default branch.",
  parallel: "How many runs may work at the same time.",
};
const PROFILE_MEANING = "The model profile of the task: which models its manager and its runs use.";
const PROFILES_ARE_CHOSEN = "Here you choose a model profile, not a single model; profiles are managed on the web Settings page.";
const REVIEW_HINT: RichText = [
  [
    ["⚠️ Nothing changed: this is the review, and no question is open."],
    [`To change a field, reply with its number: ${FIELDS.map((f, i) => `${i + 1} ${f}`).join(", ")}.`],
    [code("!create"), " creates the task, ", code("!discard"), " drops the draft, ", code("!new"), " shows the review again."],
  ],
];
/** Settings as `CreateTaskBody` names them → the draft field that sets them. */
const SETTING_FIELDS: Record<string, Field> = {
  repos: "repo",
  managerModels: "model",
  modelPolicy: "model",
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

const labelOf = (field: Field): string => field[0]!.toUpperCase() + field.slice(1);
const numberOf = (field: Field): number => FIELDS.indexOf(field) + 1;
/** `block` with `label` in front of its first line. */
const labelled = (label: string, [first, ...more]: Block): Block => [[`${label}: `, ...first!], ...more];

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
  if (first.length <= TASK_TITLE_MAX) {
    const rest = lines.slice(at + 1).join("\n").trim();
    return { title: first, rest: isVisible(rest) ? rest : "" };
  }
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

/** `repo` as an answer names it, shortened for a reply. */
function repoName(repo: TaskRepo): Span {
  return code(`${repo.copy ? "copy:" : repo.host === "gitea" ? "gitea:" : ""}${clip(repo.github, NAME_SHOWN)}`);
}

/** A profile name, stored or copied from a reply, as replies show it (`safe`), without the invisible breaks. */
const profileKey = (name: string): string => clip(name.replaceAll("\u200b", ""), NAME_SHOWN);

/** The manager's model and, per purpose, the fixed model or who picks it (with its own group when set). */
function purposeLines(profile: ModelProfileRow): Line[] {
  return [
    ["manager ", nameCode(profile.managerModel)],
    ...MODEL_PURPOSES.map((p): Line => {
      const model = profile[p.key];
      if (model !== null) return [`${p.label.toLowerCase()} `, nameCode(model)];
      const pool = profile[p.poolKey];
      if (pool === undefined) return [`${p.label.toLowerCase()}: manager picks`];
      return pool === null
        ? [`${p.label.toLowerCase()}: manager picks any model`]
        : [`${p.label.toLowerCase()}: manager picks from `, ...idList(pool)];
    }),
  ];
}

/** `ids` as code, at most `DRAFT_LIST_MAX` of them and about `ID_LIST_SHOWN` characters; the rest is counted. */
function idList(ids: string[]): Line {
  const spans: Line = [];
  let shown = 0;
  let chars = 0;
  for (const id of ids.slice(0, DRAFT_LIST_MAX)) {
    const length = clip(id, NAME_SHOWN).length;
    const separator = shown === 0 ? 0 : 2;
    if (shown > 0 && chars + separator + length > ID_LIST_SHOWN) break;
    if (shown > 0) spans.push(", ");
    spans.push(nameCode(id));
    chars += separator + length;
    shown++;
  }
  const more = ids.length - shown;
  if (more > 0) spans.push(` and ${more} more`);
  return spans;
}

/** One model's user guidance, safely rendered and bounded. */
function guidanceLine(g: ModelGuidanceEntry): Line {
  const parts = [
    ...(g.speed ? [`speed: ${g.speed}`] : []),
    ...(g.capability ? [`capability: ${g.capability}`] : []),
    ...(g.bestUse ? [`best use: ${g.bestUse}`] : []),
  ];
  return [nameCode(g.model), ...(parts.length > 0 ? [" – ", safe(parts.join("; "), DESCRIPTION_SHOWN)] : [])];
}

/** A profile's inherited shared-pool candidates, when an open purpose uses them. */
function sharedLine(profile: ModelProfileRow): Line[] {
  const shared = sharedPoolChoices(profile);
  return shared === undefined ? [] : [["the manager picks from: ", ...(shared === null ? ["any model"] : idList(shared))]];
}

/** Global model guidance lines, shared by all profiles, at most `DRAFT_LIST_MAX` entries, each text bounded. */
function guidanceLines(entries: readonly ModelGuidanceEntry[]): Line[] {
  if (entries.length === 0) return [];
  const shown = entries.slice(0, DRAFT_LIST_MAX);
  const more = entries.length - shown.length;
  return [
    ["• model guidance (shared by all profiles; user observations, not live measurements):"],
    ...shown.map((g): Line => ["  ", ...guidanceLine(g)]),
    ...(more > 0 ? [[`  … and ${more} more`]] : []),
  ];
}

/** A profile's name and models; `offered`: the models of the online runners, for a hint about others. */
function profileBlock(profile: ModelProfileRow, offered: string[]): Block {
  // Effective choices per open purpose and fixed models.
  const named = new Set([
    profile.managerModel,
    ...MODEL_PURPOSES.flatMap((p) => {
      const model = profile[p.key];
      return model !== null ? [model] : (allowedModelsForPurpose(profile, p.key) ?? []);
    }),
  ]);
  const missing = [...named].filter((id) => !offered.includes(id));
  return [
    [`profile ${quoted(profile.name)}`],
    ...purposeLines(profile).map((l): Line => ["• ", ...l]),
    ...sharedLine(profile).map((l): Line => ["• ", ...l]),
    ...(offered.length === 0
      ? [["(Not checked: no online runner lists models.)"]]
      : missing.length > 0
        ? [["(No online runner offers ", ...idList(missing), " right now. Runs need a runner that does.)"]]
        : []),
  ];
}

/** What a task was created with, for its confirmation; `model`: the profile it took its models from. */
export function createdWith(settings: TaskSettings, model?: Block): Block {
  const label = settings.repos.length === 1 ? "Repository" : "Repositories";
  return [
    [`${label}: `, ...settings.repos.flatMap((repo, i) => (i === 0 ? [repoName(repo)] : [", ", repoName(repo)]))],
    ...(model ? labelled("Model", model) : [["Model: ", nameCode(settings.managerModels.model)]]),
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

  /** The model profiles of the user who owns the tasks created here; no one else's are ever read. */
  private profiles(): ModelProfileRow[] {
    return listModelProfiles(this.deps, matrixTaskOwner(this.deps.config));
  }

  /** The global model guidance of that same owner. */
  guidance(): ModelGuidanceList {
    return getModelGuidance(this.deps, matrixTaskOwner(this.deps.config));
  }

  /** The profile a task created here starts with, if its owner has any. */
  defaultProfile(): ModelProfileRow | undefined {
    return this.profiles().find((p) => p.isDefault);
  }

  /** `profile` as a confirmation shows it. */
  describeProfile(profile: ModelProfileRow): Block {
    return profileBlock(profile, this.modelIds());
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

  // ---- The session: each returns the reply ---------------------------------------------------------

  /** `!new [text]`; `boundTitle`: the task the room follows now. */
  open(roomId: string, text: string, boundTitle: string | undefined, record: (tx: Tx) => void): RichText {
    const defaults = this.defaults;
    if (!defaults) return line(NO_TASK_SETTINGS);
    const existing = this.get(roomId);
    if (existing) {
      return this.show(roomId, existing, record, [
        ["⚠️ A draft is already open here, so no new one was started."],
        ...(text === "" ? [] : [["The text you sent with ", code("!new"), " was not used."]]),
        ["To start over, send ", code("!discard"), " and then ", code("!new"), " again."],
      ]);
    }
    const { title, rest } = splitText(text);
    if (rest.length > TASK_MESSAGE_MAX) return line(`No draft was opened. ${tooLong("description", rest.length, TASK_MESSAGE_MAX)}`);
    const preselected = this.defaultProfile();
    const draft: DraftState = {
      title,
      description: rest,
      repos: defaults.repos.map(reusable),
      model: defaults.managerModels.model,
      profile: preselected && { id: preselected.id, name: preselected.name },
      merge: defaults.merge,
      interventions: defaults.interventions,
      autoMergeFinal: defaults.autoMergeFinal,
      maxParallelRuns: defaults.maxParallelRuns,
      question: title === "" ? "title" : rest === "" ? "description" : "repo",
      toReview: false,
      updatedAt: Date.now(),
    };
    const head: Block = [["📝 New task. Nothing is created before ", code("!create"), "."]];
    if (boundTitle !== undefined) {
      head.push(
        [`This room follows ${quoted(boundTitle)}. Until the draft is created or dropped, what you write here does not reach its manager.`],
        [code("!create"), " moves the room to the new task."],
      );
    }
    if (title !== "") head.push(...this.confirmation(draft, "title"));
    if (rest !== "") head.push(...this.confirmation(draft, "description"));
    return this.show(roomId, draft, record, head);
  }

  /** Plain text in the room: null without an open draft, else it was the answer to the open question and went nowhere else. */
  answer(roomId: string, text: string, record: (tx: Tx) => void): RichText | null {
    const draft = this.get(roomId);
    if (!draft) return null;
    const { question } = draft;
    if (question === "review") {
      const field = /^\d+$/.test(text) ? FIELDS[Number(text) - 1] : FIELDS.find((f) => f === text.toLowerCase());
      return field ? this.goTo(roomId, { ...draft, toReview: true }, field, record) : REVIEW_HINT;
    }
    const change = this.change(draft, question, text);
    if ("error" in change) return this.show(roomId, draft, record, [["⚠️ Not changed. ", ...change.error]], change);
    const next = { ...draft, ...change.set };
    // A title with more lines has answered the description too.
    const answered: Field[] = question === "title" && change.set.description !== undefined ? ["title", "description"] : [question];
    return this.goOn(roomId, next, answered.at(-1)!, record, answered.flatMap((field) => this.confirmation(next, field)));
  }

  /** `!skip`. */
  skip(roomId: string, record: (tx: Tx) => void): RichText {
    if (!this.defaults) return line(NO_TASK_SETTINGS);
    const draft = this.get(roomId);
    if (!draft) return NO_DRAFT;
    const { question } = draft;
    if (question === "review") return this.show(roomId, draft, record, [["Nothing to skip: this is the review, and no question is open."]]);
    if (question === "title" && draft.title === "") return this.show(roomId, draft, record, [["⚠️ The title cannot be skipped: a task needs one."]]);
    return this.goOn(roomId, draft, question, record, [[`${labelOf(question)} kept.`]]);
  }

  /** `!back`. */
  back(roomId: string, record: (tx: Tx) => void): RichText {
    if (!this.defaults) return line(NO_TASK_SETTINGS);
    const draft = this.get(roomId);
    if (!draft) return NO_DRAFT;
    const { question } = draft;
    if (question === "review") return this.show(roomId, draft, record, [["You are at the review already. Reply with a field's number to change it."]]);
    if (draft.toReview) return this.goTo(roomId, { ...draft, toReview: false }, "review", record, [[`${labelOf(question)} not changed.`]]);
    const previous = FIELDS[FIELDS.indexOf(question) - 1];
    if (!previous) return this.show(roomId, draft, record, [["This is the first question; there is none before it."]]);
    return this.goTo(roomId, draft, previous, record);
  }

  /** To what follows the answered or skipped `field`. */
  private goOn(roomId: string, draft: DraftState, field: Field, record: (tx: Tx) => void, head: Block): RichText {
    const next = draft.toReview ? "review" : (FIELDS[FIELDS.indexOf(field) + 1] ?? "review");
    return this.goTo(roomId, { ...draft, toReview: false }, next, record, head);
  }

  /** Stores the changed `draft` with `question` open, and asks it below `head`. */
  private goTo(roomId: string, draft: DraftState, question: Question, record: (tx: Tx) => void, head?: Block): RichText {
    return this.show(roomId, { ...draft, question, updatedAt: Date.now() }, record, head);
  }

  /**
   * The open question (or the review) below `head`. Stores the draft with the list the question shows; repeating a
   * question is no change of the draft, so only `goTo` extends its life.
   */
  private show(roomId: string, draft: DraftState, record: (tx: Tx) => void, head?: Block, narrowed?: Narrowed): RichText {
    let text: RichText;
    let shown = draft;
    switch (draft.question) {
      case "review":
        text = this.reviewText(draft);
        break;
      case "repo": {
        const known = this.knownRepos();
        shown = { ...draft, repoList: known.slice(0, DRAFT_LIST_MAX) };
        text = this.questionText(draft, "repo", this.repoOptions(known));
        break;
      }
      case "model": {
        const profiles = this.profiles();
        if (profiles.length > 0) {
          const listed = narrowed?.profiles ?? profiles;
          shown = { ...draft, modelList: undefined, profileList: listed.slice(0, DRAFT_LIST_MAX).map((p) => p.id) };
          text = this.questionText(draft, "model", this.profileOptions(draft, listed), PROFILE_MEANING);
          break;
        }
        const ids = narrowed?.models ?? this.modelIds();
        // Without any, the model list shown before stays the one that numbers mean.
        shown = { ...draft, profileList: undefined, ...(ids.length > 0 ? { modelList: ids.slice(0, DRAFT_LIST_MAX) } : {}) };
        text = this.questionText(draft, "model", this.modelOptions(draft, ids));
        break;
      }
      default:
        text = this.questionText(draft, draft.question, this.options(draft, draft.question));
    }
    this.save(roomId, shown, record);
    return head ? [head, ...text] : text;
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

  /**
   * `!create [arg]`: the task to create, or why it cannot be, with the question of the field at fault open. The caller
   * removes the draft in the transaction that stores the task.
   */
  taskBody(
    roomId: string,
    arg: string,
    record: (tx: Tx) => void,
  ): { body: CreateTaskBody; model?: Block; profileUsed: boolean } | { error: RichText } {
    const defaults = this.defaults;
    if (!defaults) return { error: line(NO_TASK_SETTINGS) };
    const draft = this.get(roomId);
    if (!draft) return { error: NO_DRAFT };
    if (arg !== "") {
      return {
        error: line(code("!create"), " takes no text, so nothing was created and the draft is unchanged. Send only ", code("!create"), "."),
      };
    }
    const problems = this.problems(draft);
    if (problems.length > 0) return { error: this.refusal(roomId, draft, problems, record) };
    // As stored now; `problems` has refused a deleted one.
    const profile = draft.profile && this.profiles().find((p) => p.id === draft.profile!.id);
    // With another manager model the task no longer follows the config's profile: its limits stay, its name would be wrong.
    const { modelPolicy } = defaults;
    const models = profile
      ? taskModelsOf(profile, this.guidance())
      : {
          managerModels: { ...defaults.managerModels, model: draft.model },
          ...(modelPolicy ? { modelPolicy: draft.model === defaults.managerModels.model ? modelPolicy : { ...modelPolicy, profile: undefined } } : {}),
        };
    const parsed = CreateTaskBody.safeParse({
      title: draft.title,
      message: isVisible(draft.description) ? draft.description : draft.title,
      settings: {
        ...defaults,
        repos: draft.repos,
        ...models,
        merge: draft.merge,
        interventions: draft.interventions,
        autoMergeFinal: draft.autoMergeFinal,
        maxParallelRuns: draft.maxParallelRuns,
      },
    });
    if (parsed.success) {
      return { body: parsed.data, model: profile && this.describeProfile(profile), profileUsed: profile !== undefined };
    }
    return {
      error: this.refusal(
        roomId,
        draft,
        parsed.error.issues.map((i) => ({
          field: i.path[0] === "settings" ? (SETTING_FIELDS[String(i.path[1])] ?? "repo") : i.path[0] === "title" ? "title" : "description",
          text: [safe(i.message, PROBLEM_SHOWN)],
        })),
        record,
      ),
    };
  }

  /**
   * The reply when `TaskService.create` refuses a body `CreateTaskBody` accepted: always for a repository, since the
   * schema has checked everything else the manager runs with.
   */
  refused(roomId: string, message: string, record: (tx: Tx) => void): RichText {
    const draft = this.get(roomId);
    return draft ? this.refusal(roomId, draft, [{ field: "repo", text: [safe(message, PROBLEM_SHOWN)] }], record) : NO_DRAFT;
  }

  /** Opens the question of the first of `problems`; the review follows it and shows what is still wrong. */
  private refusal(roomId: string, draft: DraftState, problems: Problem[], record: (tx: Tx) => void): RichText {
    return this.goTo(roomId, { ...draft, toReview: true }, problems[0]!.field, record, [
      ["⚠️ The task was not created. Your draft is kept."],
      ...problems.map((p): Line => [`${labelOf(p.field)}: `, ...p.text]),
    ]);
  }

  // ---- Values --------------------------------------------------------------------------------------

  private change(draft: DraftState, field: Field, value: string): Change {
    switch (field) {
      case "title": {
        const { title, rest } = splitText(value);
        if (title === "") return { error: ["A title needs visible characters."] };
        if (rest === "") return { set: { title } };
        // One line too long for a title would take the place of a description that is there already.
        if (!value.includes("\n") && isVisible(draft.description)) return { error: [tooLong("title", value.length, TASK_TITLE_MAX)] };
        if (rest.length > TASK_MESSAGE_MAX) return { error: [tooLong("description", rest.length, TASK_MESSAGE_MAX)] };
        return { set: { title, description: rest } };
      }
      case "description":
        if (!isVisible(value)) return { error: ["Your text has no visible characters."] };
        return value.length > TASK_MESSAGE_MAX ? { error: [tooLong("description", value.length, TASK_MESSAGE_MAX)] } : { set: { description: value } };
      case "merge":
      case "answers":
      case "automerge": {
        const word = value.toLowerCase();
        const choice = /^\d+$/.test(word) ? CHOICES[field][Number(word) - 1] : CHOICES[field].find((c) => c.word === word);
        return choice ? { set: choice.set } : { error: [`${quoted(value)} is none of the choices.`] };
      }
      case "parallel": {
        const n = /^\d+$/.test(value) ? S.maxParallelRuns.safeParse(Number(value)) : undefined;
        return n?.success ? { set: { maxParallelRuns: n.data } } : { error: [`${quoted(value)} is not a number from 1 to 20.`] };
      }
      case "repo":
        return this.changeRepos(draft, value);
      case "model":
        return this.changeModel(draft, value);
    }
  }

  private changeRepos(draft: DraftState, value: string): Change {
    const known = this.knownRepos();
    const repos: TaskRepo[] = [];
    const refuse = (...why: Line): Change => ({ error: why });
    const words = value.split(/[\s,]+/).filter((w) => w !== "");
    if (words.length === 0) return refuse("Name at least one repository.");
    if (words.length > TASK_REPOS_MAX) return refuse(`A task can have at most ${TASK_REPOS_MAX} repositories, not ${words.length}.`);
    for (const word of words) {
      let repo: TaskRepo | undefined;
      if (/^\d+$/.test(word)) {
        repo = draft.repoList?.[Number(word) - 1];
        if (!repo) return refuse(`The list has no number ${safe(word, NAME_SHOWN)}.`);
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

  private changeProfile(draft: DraftState, value: string, profiles: ModelProfileRow[]): Change {
    const refuse = (why: Line, listed = profiles): Change => ({ error: why, profiles: listed });
    const choose = ({ id, name }: ModelProfileRow): Change => ({ set: { profile: { id, name } } });
    const needle = profileKey(value);
    const lower = needle.toLowerCase();
    // As with models: the name as written wins over one that differs in case.
    const exact = profiles.filter((p) => profileKey(p.name) === needle);
    const same = exact.length === 1 ? exact : profiles.filter((p) => profileKey(p.name).toLowerCase() === lower);
    if (/^\d+$/.test(value)) {
      const noNumber: Line = [`The list has no number ${safe(value, NAME_SHOWN)}.`];
      // Without a shown list of profiles the number meant something else, also next to a profile of that name.
      if (!draft.profileList) return refuse(noNumber);
      const id = draft.profileList[Number(value) - 1];
      if (id !== undefined) {
        const listed = profiles.find((p) => p.id === id);
        return listed ? choose(listed) : refuse([`The profile with number ${safe(value, NAME_SHOWN)} was deleted.`]);
      }
      // A name of digits; no partial match, or a wrong number would pick a profile like "GPT-4".
      if (same.length === 0) return refuse(noNumber);
    }
    if (same.length === 0) {
      // Part of a name must not turn a model id, or a reply to a list of models, into a profile.
      if (this.modelIds().some((id) => id.toLowerCase() === lower)) return refuse([`${quoted(value)} is a model. ${PROFILES_ARE_CHOSEN}`]);
      if (!draft.profileList) return refuse([`No profile is named ${quoted(value)}. ${PROFILES_ARE_CHOSEN} Choose one from this list.`]);
    }
    const matches = same.length > 0 ? same : profiles.filter((p) => profileKey(p.name).toLowerCase().includes(lower));
    if (needle !== "" && matches.length === 1) return choose(matches[0]!);
    if (needle === "" || matches.length === 0) return refuse([`No profile is named like ${quoted(value)}. ${PROFILES_ARE_CHOSEN}`]);
    return refuse([`${quoted(value)} fits several profiles; choose one by its number.`], matches);
  }

  private changeModel(draft: DraftState, value: string): Change {
    const profiles = this.profiles();
    if (profiles.length > 0) return this.changeProfile(draft, value, profiles);
    // The reply was meant for a list of profiles: never read it as a model.
    if (draft.profileList) return { error: ["There are no model profiles anymore, so choose a model."] };
    const set = (model: string): Change => ({ set: { model, profile: undefined } });
    const ids = this.modelIds();
    if (ids.includes(value)) return set(value);
    const refuse = (why: Line, models: string[]): Change => ({ error: why, models });
    const noModels = "No online runner lists models right now";
    if (/^\d+$/.test(value)) {
      const id = draft.modelList?.[Number(value) - 1];
      if (id !== undefined && (ids.length === 0 || ids.includes(id))) return set(id);
      if (ids.length === 0) return { error: [`${noModels}, so there is no number ${safe(value, NAME_SHOWN)}. Send the exact id of a model.`] };
      return refuse(id === undefined ? [`The list has no number ${safe(value, NAME_SHOWN)}.`] : ["No online runner offers ", nameCode(id), " anymore."], ids);
    }
    if (ids.length === 0) {
      if (/\s/.test(value) || value.length > NAME_SHOWN) return { error: [`${noModels}, and ${quoted(value)} is not a model id. Send the exact id.`] };
      return set(value);
    }
    const needle = value.toLowerCase();
    const same = ids.filter((id) => id.toLowerCase() === needle);
    const matches = same.length === 1 ? same : ids.filter((id) => id.toLowerCase().includes(needle));
    if (matches.length === 1) return set(matches[0]!);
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
    const problems: Problem[] = draft.title === "" ? [{ field: "title", text: ["missing, a task needs one."] }] : [];
    for (const repo of draft.repos) {
      const text = this.repoError(repo);
      if (text !== null) problems.push({ field: "repo", text });
    }
    const { profile } = draft;
    if (profile && !this.profiles().some((p) => p.id === profile.id)) {
      problems.push({ field: "model", text: [`the profile ${quoted(profile.name)} was deleted.`] });
    }
    return problems;
  }

  // ---- Texts ---------------------------------------------------------------------------------------

  /** All fields with their numbers and values, what is wrong with them, and how to go on. */
  private reviewText(draft: DraftState): RichText {
    // A profile replaces the config's models.
    const others = draft.profile ? undefined : this.defaults?.managerModels;
    const roles = [...(others?.smolModel === undefined ? [] : [["smol", others.smolModel]]), ...Object.entries(others?.modelRoles ?? {})];
    const guidance = draft.profile ? guidanceLines(this.guidance()) : [];
    const problems = this.problems(draft);
    return [
      [[{ bold: "📝 Review of the new task" }], ["Nothing is created yet."]],
      FIELDS.flatMap((field) => [
        ...labelled(`${numberOf(field)}. ${labelOf(field)}`, this.valueText(draft, field)),
        ...(field === "model" ? [...guidance, ...roles.map(([role, id]): Line => [`• ${safe(role!)}: `, nameCode(id!), " (from the server config)"])] : []),
      ]),
      [
        ...problems.map((p): Line => [`⚠️ ${labelOf(p.field)}: `, ...p.text, ` Reply ${numberOf(p.field)} to change it.`]),
        ...(problems.length === 0 ? [["✅ Ready to create."]] : []),
        ["To change a field, reply with its number."],
        [code("!create"), " – create the task"],
        [code("!discard"), " – drop the draft"],
      ],
    ];
  }

  /** One question; `options`: what can be chosen and how to reply. */
  private questionText(draft: DraftState, field: Field, options: Block, meaning = MEANING[field]): RichText {
    const now: Block = field === "merge" || field === "answers" || field === "automerge" ? [[CHOICES[field].find((c) => c.is(draft))!.word]] : this.valueText(draft, field);
    const missing = field === "title" && draft.title === "";
    const controls: Line[] = [];
    if (draft.toReview) controls.push(missing ? [code("!back"), " to the review"] : [code("!skip"), " keeps it, back to the review"]);
    else {
      if (!missing) controls.push([code("!skip"), " keeps it"]);
      if (field !== FIELDS[0]) controls.push([code("!back"), " previous question"]);
    }
    if (!missing) controls.push([code("!create"), draft.toReview ? " creates the task" : " creates the task now, without more questions"]);
    controls.push([code("!discard"), " drops the draft"]);
    return [
      [[{ bold: `${numberOf(field)}/${FIELDS.length} · ${labelOf(field)}` }], [meaning], ...labelled("Now", now)],
      options,
      [controls.flatMap((c, i) => (i === 0 ? c : [" · ", ...c]))],
    ];
  }

  private confirmation(draft: DraftState, field: Field): Block {
    return labelled(`✅ ${labelOf(field)}`, this.valueText(draft, field));
  }

  /** The current value of a field in plain words. */
  private valueText(draft: DraftState, field: Field): Block {
    switch (field) {
      case "title":
        return [[draft.title === "" ? "missing" : safe(draft.title, TASK_TITLE_MAX)]];
      case "description": {
        const { length } = draft.description;
        if (!isVisible(draft.description)) return [["none – the title becomes the first message to the manager"]];
        const cut = length > DESCRIPTION_SHOWN ? ` (${length} characters)` : "";
        return [[`${safe(draft.description, DESCRIPTION_SHOWN)}${cut}`]];
      }
      case "repo": {
        const [first, ...more] = draft.repos.map(repoText);
        if (more.length === 0) return [first!];
        return [[`${draft.repos.length} repositories`], ["• ", ...first!, " (the manager reads this one)"], ...more.map((r): Line => ["• ", ...r])];
      }
      case "model": {
        if (draft.profile) {
          const { id, name } = draft.profile;
          const profile = this.profiles().find((p) => p.id === id);
          return profile ? this.describeProfile(profile) : [[`profile ${quoted(name)} – deleted`]];
        }
        const models = this.modelIds();
        const note =
          models.length === 0
            ? "not checked, no online runner lists models"
            : models.includes(draft.model)
              ? "the manager's main model"
              : "no online runner offers it right now";
        return [[nameCode(draft.model), ` – ${note}`]];
      }
      case "merge":
        return [[`${draft.merge} – ${MERGE_WORDS[draft.merge]}${draft.merge === "direct" && draft.repos.some((r) => r.copy) ? "; private copies still use one branch" : ""}`]];
      case "answers":
        return [
          [
            draft.interventions === "manager"
              ? "manager – it answers the questions and permission requests of its runs"
              : "me – you answer the questions and permission requests of the runs",
          ],
        ];
      case "automerge":
        return [
          [
            draft.autoMergeFinal
              ? `on – the manager may merge into the default branch${draft.repos.some((r) => r.copy) ? ", except in private copies" : ""}`
              : "off – you merge into the default branch yourself",
          ],
        ];
      case "parallel":
        return [[`${draft.maxParallelRuns} – at most ${plural(draft.maxParallelRuns, "run")} at the same time`]];
    }
  }

  private options(draft: DraftState, field: Exclude<Field, "repo" | "model">): Block {
    switch (field) {
      case "title":
        return [["Reply with the title. If you send more lines, they become the description."]];
      case "description":
        return [[isVisible(draft.description) ? "Reply with a new text; it replaces this one." : "Reply with the text."]];
      case "parallel":
        return [["Reply with a number from 1 to 20."]];
      default:
        return [...CHOICES[field].map((c, i): Line => [`${i + 1}. ${c.word} – ${c.text}`]), ["Reply with a number or the word."]];
    }
  }

  private repoOptions(known: TaskRepo[]): Block {
    const { gitea } = this.deps.config;
    const shown = known.slice(0, DRAFT_LIST_MAX);
    return [
      ...shown.map((r, i): Line => [`${i + 1}. `, ...repoText(r)]),
      ...(known.length > shown.length ? [[`… and ${known.length - shown.length} more; choose those by name.`]] : []),
      shown.length === 0
        ? ["No repositories are known yet. Reply with one or more names:"]
        : ["Reply with one or more numbers", ...(shown.length > 1 ? [", like ", code("1 2"), ","] : []), " or names:"],
      ["• ", code("owner/name"), " – on GitHub"],
      ...(gitea
        ? [
            ["• ", code(`gitea:${gitea.org}/name`), " – on Gitea"],
            ["• ", code("copy:owner/name"), " – private Gitea copy of a public GitHub repository"],
          ]
        : []),
    ];
  }

  private profileOptions(draft: DraftState, profiles: ModelProfileRow[]): Block {
    const shown = profiles.slice(0, DRAFT_LIST_MAX);
    return [
      ...shown.flatMap((p, i): Line[] => [
        [
          `${i + 1}. ${safe(p.name, NAME_SHOWN)}${p.isDefault ? " (default)" : ""}${p.id === draft.profile?.id ? " (current)" : ""} – `,
          ...purposeLines(p).flatMap((l, j) => (j === 0 ? l : [", ", ...l])),
        ],
        ...sharedLine(p).map((l): Line => ["  ", ...l]),
      ]),
      ...(profiles.length > shown.length ? [[`… and ${profiles.length - shown.length} more; a part of the name finds them.`]] : []),
      ...guidanceLines(this.guidance()),
      ["Reply with a number, a name or a unique part of one. Profiles are managed on the web Settings page."],
    ];
  }

  private modelOptions(draft: DraftState, ids: string[]): Block {
    if (ids.length === 0) return [["No online runner lists models right now. Reply with the exact id of a model; it is not checked."]];
    const shown = ids.slice(0, DRAFT_LIST_MAX);
    return [
      ...shown.map((id, i): Line => [`${i + 1}. `, nameCode(id), draft.profile === undefined && id === draft.model ? " (current)" : ""]),
      ...(ids.length > shown.length ? [[`… and ${ids.length - shown.length} more; a part of the id finds them.`]] : []),
      ["Reply with a number, an id or a unique part of one."],
    ];
  }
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
