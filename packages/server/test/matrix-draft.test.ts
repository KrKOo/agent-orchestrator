import { describe, expect, test } from "bun:test";
import type { ModelProfileBody, TaskRepo } from "@orch/protocol";
import { eq, like } from "drizzle-orm";
import { PASSWORD_USER_ID } from "../src/auth/session";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { MatrixService } from "../src/matrix";
import { DRAFT_LIST_MAX, DRAFT_TTL_MS } from "../src/matrix-draft";
import { CHUNK_MAX, CONTENT_MAX_BYTES } from "../src/matrix-format";
import { createModelProfile, deleteModelProfile, setDefaultModelProfile, updateModelProfile } from "../src/model-profile-ops";
import { setModelGuidance } from "../src/model-guidance-ops";
import { addTask, caps, connectRunner } from "./helpers";
import { ALICE, ROOM, setup } from "./matrix-helpers";

const MODEL = "anthropic/claude-sonnet-4-5";
const taskSettings = {
  repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
  managerModels: { model: MODEL, smolModel: "anthropic/haiku", modelRoles: { plan: "openai/gpt-plan" } },
};
const GITEA = { url: "https://git.test", org: "orch", token: "gitea-secret" };

/** The room's stored draft, or undefined. */
function stored(deps: AppDeps, roomId = ROOM): Record<string, unknown> | undefined {
  const row = deps.db.select().from(schema.matrixState).where(eq(schema.matrixState.key, `draft:${roomId}`)).get();
  return row && (JSON.parse(row.value) as Record<string, unknown>);
}

function putDraft(deps: AppDeps, value: string): void {
  deps.db.update(schema.matrixState).set({ value }).where(eq(schema.matrixState.key, `draft:${ROOM}`)).run();
}

function withRepos(deps: AppDeps, repos: TaskRepo[], over: Parameters<typeof addTask>[1] = {}): string {
  const id = addTask(deps, over);
  deps.db.update(schema.tasks).set({ settings: { ...deps.tasks.get(id)!.settings, repos } }).where(eq(schema.tasks.id, id)).run();
  return id;
}

function offerModels(deps: AppDeps, ids: string[]): void {
  connectRunner(deps, "r1", caps({ models: ids.map((id) => ({ id, name: id })) }));
}

type Say = (text: string) => Promise<string[]>;
const FIELDS = ["title", "description", "repo", "model", "merge", "answers", "automerge", "parallel"];

/** Opens a draft titled X and goes to the question of `field`; returns that question. */
async function openAt(say: Say, field: string): Promise<string> {
  let [reply] = await say("!new X");
  for (let i = 1; i < FIELDS.indexOf(field); i++) [reply] = await say("!skip");
  expect(reply).toContain(`${FIELDS.indexOf(field) + 1}/8 · `);
  return reply!;
}

/** Opens a draft titled X and goes to its review; returns that. */
async function openReview(say: Say): Promise<string> {
  await openAt(say, "parallel");
  return (await say("!skip"))[0]!;
}

/** From the review: asks `field` again and answers it. */
async function edit(say: Say, field: string, value: string): Promise<string> {
  await say(field);
  return (await say(value))[0]!;
}

/** Makes the next transaction fail, as a crash right before or after its commit would. */
function crash(deps: AppDeps, when: "before commit" | "after commit"): void {
  const real = deps.db.transaction.bind(deps.db);
  deps.db.transaction = ((fn: Parameters<typeof real>[0]) => {
    deps.db.transaction = real;
    const out = real((tx) => {
      const res = fn(tx);
      if (when === "before commit") throw new Error("crash");
      return res;
    });
    if (when === "after commit") throw new Error("crash");
    return out;
  }) as typeof deps.db.transaction;
}

describe("Matrix task drafts", () => {
  test("asks one field at a time, reviews them, and !create creates the task and binds the room", async () => {
    const { deps, say } = setup({ taskSettings });
    withRepos(deps, [{ host: "github", github: "acme/lib" }], { status: "archived" });
    offerModels(deps, [MODEL, "openai/gpt-5"]);
    const path: [string, string[]][] = [
      ["!new", ["Nothing is created before !create", "1/8 · Title", "Now: missing", "!discard"]],
      ["Fix the login", ["✅ Title: Fix the login", "2/8 · Description", "Now: none", "!skip", "!back", "!create"]],
      ["It fails on Safari.\nSee the logs.", ["✅ Description: It fails on Safari. See the logs.", "3/8 · Repo", "Now: acme/app", "2. acme/lib"]],
      ["2, 1", ["✅ Repo: 2 repositories", "4/8 · Model", `1. ${MODEL} (current)`, "2. openai/gpt-5"]],
      ["2", ["✅ Model: openai/gpt-5", "5/8 · Merge", "Now: auto", "2. integration – ", "3. direct – "]],
      ["3", ["✅ Merge: direct", "6/8 · Answers", "Now: manager", "1. manager – ", "2. me – "]],
      ["ME", ["✅ Answers: me", "7/8 · Automerge", "Now: off", "1. on – ", "2. off – "]],
      ["1", ["✅ Automerge: on", "8/8 · Parallel", "Now: 3", "1 to 20"]],
      ["2", ["✅ Parallel: 2", "Review", "1. Title: Fix the login", "2. Description: It fails", "3. Repo: 2 repositories", "4. Model: openai/gpt-5", "smol: anthropic/haiku", "plan: openai/gpt-plan", "5. Merge: direct", "6. Answers: me", "7. Automerge: on", "8. Parallel: 2", "Ready to create"]],
    ];
    for (const [text, parts] of path) {
      const replies = await say(text);
      expect(replies).toHaveLength(1);
      for (const part of parts) expect(replies[0]).toContain(part);
      expect(replies[0]!.match(/^\d\/8 · /gm) ?? []).toHaveLength(parts.includes("Review") ? 0 : 1);
    }
    expect(deps.tasks.list(false)).toHaveLength(0);
    const [created] = await say("!create");
    expect(created).toContain('Created task "Fix the login"');
    expect(created).toContain("Model: openai/gpt-5");
    const [task] = deps.tasks.list(false);
    expect(deps.tasks.messages(task!.id).map((m) => m.text)).toEqual(["It fails on Safari.\nSee the logs."]);
    expect(task!.settings).toEqual({
      repos: [{ host: "github", github: "acme/lib" }, { host: "github", github: "acme/app", localPath: "/Users/me/Documents/repo" }],
      merge: "direct",
      interventions: "user",
      autoMergeFinal: true,
      maxParallelRuns: 2,
      managerModels: { ...taskSettings.managerModels, model: "openai/gpt-5" },
      allowNetworkModes: ["gateway_only", "allowlist"],
    });
    expect(deps.db.select().from(schema.matrixRooms).get()).toMatchObject({ roomId: ROOM, taskId: task!.id });
    expect(stored(deps)).toBeUndefined();
    // The draft is gone: plain text goes to the manager again.
    expect(await say("and the logout")).toEqual([]);
    expect(deps.tasks.messages(task!.id)).toHaveLength(2);
  });

  test("!new takes the title and the description, and starts at the first question they do not answer", async () => {
    const { deps, say } = setup({ taskSettings });
    const [one] = await say("!new Fix the login");
    expect(one).toContain("✅ Title: Fix the login");
    expect(one).toContain("2/8 · Description");
    await say("!discard");
    const [both] = await say("!new Fix the login\nIt fails.\nSee the logs.");
    expect(both).toContain("✅ Description: It fails. See the logs.");
    expect(both).toContain("3/8 · Repo");
    // The defaults are fine: no more answers needed.
    await say("!create");
    const [task] = deps.tasks.list(false);
    expect(task!.settings).toEqual(deps.config.matrix!.taskSettings!);
    expect(deps.tasks.messages(task!.id)[0]!.text).toBe("It fails.\nSee the logs.");
  });

  test("a model policy of the config stays; its profile name only while the manager model is the profile's", async () => {
    const limits = {
      implementation: "openai/impl",
      review: null,
      light: null,
      pool: [MODEL],
      implementationPool: ["openai/ignored"],
      reviewPool: null,
      lightPool: ["anthropic/haiku"],
      modelGuidance: [{ model: MODEL, speed: "fast", capability: "strong", bestUse: "everyday work" }],
    };
    const modelPolicy = { profile: { id: "1", name: "Daily" }, ...limits };
    const { deps, say } = setup({ taskSettings: { ...taskSettings, modelPolicy } });
    // The config policy is not a model profile: global guidance does not replace its configured guidance.
    setModelGuidance(deps, null, [{ model: "p/global", speed: "global" }]);
    offerModels(deps, [MODEL, "openai/gpt-5"]);
    await say("!new Keep it");
    await say("!create");
    expect(deps.tasks.list(false).find((t) => t.title === "Keep it")!.settings.modelPolicy).toEqual(modelPolicy);
    await openReview(say);
    await edit(say, "model", "openai/gpt-5");
    await say("!create");
    const { settings } = deps.tasks.list(false).find((t) => t.title === "X")!;
    expect(settings.managerModels.model).toBe("openai/gpt-5");
    expect(settings.modelPolicy).toEqual(limits);
  });

  test("the plain-text shortcut keeps a config policy and its guidance when it takes no model profile", async () => {
    const limits = {
      implementation: "openai/impl",
      review: null,
      light: null,
      pool: [MODEL],
      implementationPool: ["openai/ignored"],
      reviewPool: null,
      lightPool: ["anthropic/haiku"],
      modelGuidance: [{ model: MODEL, speed: "fast", capability: "strong", bestUse: "everyday work" }],
    };
    const modelPolicy = { profile: { id: "1", name: "Daily" }, ...limits };
    const { deps, say } = setup({ taskSettings: { ...taskSettings, modelPolicy } });
    setModelGuidance(deps, null, [{ model: "p/global", speed: "global" }]);
    await say("Plain shortcut");
    expect(deps.tasks.list(false).find((t) => t.title === "Plain shortcut")!.settings.modelPolicy).toEqual(modelPolicy);
  });

  test("!skip keeps every default but not a missing title; !create asks for that too", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new");
    const [refused] = await say("!skip");
    expect(refused).toContain("cannot be skipped");
    expect(refused).toContain("1/8 · Title");
    await say("Fix it");
    for (const field of FIELDS.slice(2)) expect((await say("!skip"))[0]!.toLowerCase()).toContain(`/8 · ${field}`);
    expect((await say("!skip"))[0]).toContain("Review");
    await say("!create");
    expect(deps.tasks.list(false)[0]!.settings).toEqual(deps.config.matrix!.taskSettings!);

    await say("!new");
    const [missing] = await say("!create");
    expect(missing).toContain("not created");
    expect(missing).toContain("1/8 · Title");
    expect(deps.tasks.list(false)).toHaveLength(1);
    expect((await say("Second"))[0]).toContain("Review");
    await say("!create");
    expect(deps.tasks.list(false).map((t) => t.title).sort()).toEqual(["Fix it", "Second"]);
  });

  test("the title and the description are literal; a title with more lines fills both", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new");
    expect((await say("3"))[0]).toContain("✅ Title: 3");
    expect((await say("skip"))[0]).toContain("✅ Description: skip");
    expect(stored(deps)).toMatchObject({ title: "3", description: "skip", question: "repo" });
    await say("!discard");
    await say("!new");
    const [both] = await say("Title\n\n2\nmore");
    expect(both).toContain("3/8 · Repo");
    expect(stored(deps)).toMatchObject({ title: "Title", description: "2\nmore" });
    // A new answer replaces the old one.
    expect((await say("!back"))[0]).toContain("Now: 2 more");
    await say("other");
    expect(stored(deps)!.description).toBe("other");
  });

  test("!back returns to the previous question, and stays at the first one", async () => {
    const { deps, say } = setup({ taskSettings });
    await openAt(say, "merge");
    await say("direct");
    const [merge] = await say("!back");
    expect(merge).toContain("5/8 · Merge");
    expect(merge).toContain("Now: direct");
    for (const field of ["Model", "Repo", "Description", "Title"]) expect((await say("!back"))[0]).toContain(`/8 · ${field}`);
    const [first] = await say("!back");
    expect(first).toContain("first question");
    expect(first).toContain("1/8 · Title");
    expect((await say("Renamed"))[0]).toContain("2/8 · Description");
    expect(stored(deps)).toMatchObject({ title: "Renamed", merge: "direct" });
  });

  test("the review asks one field again, by number or name, and comes back", async () => {
    const { deps, say } = setup({ taskSettings });
    await openReview(say);
    expect((await say("5"))[0]).toContain("5/8 · Merge");
    const [changed] = await say("direct");
    expect(changed).toContain("Review");
    expect(changed).toContain("5. Merge: direct");
    expect((await say("Parallel"))[0]).toContain("8/8 · Parallel");
    expect((await say("nope"))[0]).toContain("8/8 · Parallel");
    expect((await say("5"))[0]).toContain("8. Parallel: 5");
    const before = stored(deps)!;
    for (const command of ["!skip", "!back"]) {
      await say("merge");
      expect((await say(command))[0]).toContain("Review");
      // There is no question to leave at the review itself.
      expect((await say(command))[0]).toContain("Review");
    }
    for (const other of ["0", "9", "looks good"]) {
      const [hint] = await say(other);
      expect(hint).toContain("Nothing changed");
      expect(hint).toContain("5 merge");
    }
    expect({ ...stored(deps), updatedAt: 0 }).toEqual({ ...before, updatedAt: 0 });
    // A longer title must not take the place of the description.
    await edit(say, "description", "keep me");
    expect(await edit(say, "title", "x".repeat(201))).toContain("at most 200");
    expect(stored(deps)).toMatchObject({ title: "X", description: "keep me", question: "title" });
  });

  test("!set is an unknown command; !skip and !back need a draft", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new X");
    const before = stored(deps);
    expect((await say("!set merge direct"))[0]).toContain("Unknown command !set");
    expect(stored(deps)).toEqual(before);
    await say("!discard");
    for (const cmd of ["!skip", "!back"]) expect((await say(cmd))[0]).toContain("No draft is open");
  });

  test("a draft of the version without questions goes on at the review, or at its missing title", async () => {
    const { deps, say } = setup({ taskSettings });
    const old = (title: string) => {
      const { question: _, toReview: __, repoList: ___, ...draft } = stored(deps)!;
      putDraft(deps, JSON.stringify({ ...draft, title, merge: "direct" }));
    };
    await say("!new X");
    old("X");
    expect((await say("more detail"))[0]).toContain("this is the review");
    expect((await say("!new"))[0]).toContain("5. Merge: direct");
    expect((await say("3"))[0]).toContain("3/8 · Repo");
    expect((await say("1"))[0]).toContain("Review");
    old("");
    expect((await say("The title"))[0]).toContain("1. Title: The title");
    await say("!create");
    expect(deps.tasks.list(false)[0]).toMatchObject({ title: "The title", settings: { merge: "direct" } });
  });

  test("without a description the title is the first message; a first line too long for a title is kept whole", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new Fix the login");
    await say("!create");
    expect(deps.tasks.messages(deps.tasks.list(false)[0]!.id)[0]!.text).toBe("Fix the login");

    const long = "word ".repeat(60).trim();
    await say(`!new ${long}`);
    expect(stored(deps)!.description).toBe(long);
    expect(String(stored(deps)!.title)).toHaveLength(200);
  });

  test("a title needs a visible character", async () => {
    const { deps, say } = setup({ taskSettings });
    for (const blank of ["\u202E", "\u200B", "\u3164"]) {
      expect((await say(`!new ${blank}`))[0]).toContain("1/8 · Title");
      const before = stored(deps);
      const [refused] = await say(blank);
      expect(refused).toContain("needs visible characters");
      expect(refused).toContain("1/8 · Title");
      expect(stored(deps)).toEqual(before);
      await say("Real title");
      expect((await say(blank))[0]).toContain("no visible characters");
      expect(stored(deps)).toMatchObject({ title: "Real title", description: "", question: "description" });
      await say("!discard");
    }
    await say("!new \u200B\nReal title\ndetails");
    expect(stored(deps)).toMatchObject({ title: "Real title", description: "details" });
  });

  test("in a bound room answers do not reach the manager, and other commands keep working", async () => {
    const { deps, svc, say } = setup({ taskSettings });
    const id = addTask(deps, { title: "Old task" });
    svc.bind(ROOM, id);
    const [start] = await say("!new Next thing");
    expect(start).toContain('This room follows "Old task"');
    expect(start).toContain("does not reach its manager");
    const [reply] = await say("more detail");
    expect(reply).toContain("✅ Description: more detail");
    expect(reply).not.toContain("Old task");
    await say("nonsense");
    expect(deps.tasks.messages(id)).toHaveLength(0);
    const before = stored(deps);
    expect((await say("!status"))[0]).toContain("Old task");
    expect((await say("!tasks"))[0]).toContain("Old task");
    expect((await say(`!use ${id}`))[0]).toContain("what you write answers its questions");
    expect(stored(deps)).toEqual(before);
    // Drafts are per room.
    svc.bind("!other:ex.org", id);
    expect(await say("hello", ALICE, "!other:ex.org")).toEqual([]);
    expect(deps.tasks.messages(id)).toHaveLength(1);
    await say("!create");
    expect(deps.db.select().from(schema.matrixRooms).where(eq(schema.matrixRooms.roomId, ROOM)).get()!.taskId).not.toBe(id);
  });

  test("a second !new keeps the open draft; !discard drops it", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new First\ndetails");
    const before = stored(deps);
    const [reply] = await say("!new Second");
    expect(reply).toContain("already open");
    expect(reply).toContain("3/8 · Repo");
    expect(reply).toContain("!discard");
    expect(stored(deps)).toEqual(before);
    expect((await say("!discard"))[0]).toContain('"First"');
    expect(stored(deps)).toBeUndefined();
    expect(deps.tasks.list(true)).toHaveLength(0);
    for (const cmd of ["!discard", "!create"]) expect((await say(cmd))[0]).toContain("No draft is open");
    expect((await say("!new Second"))[0]).toContain("Title: Second");
  });

  test("!create with text creates nothing", async () => {
    const { deps, say } = setup({ taskSettings });
    // Without a draft, there is none the text could be added to.
    const [none] = await say("!create Other");
    expect(none).toContain("No draft is open");
    expect(none).toContain("!new");
    expect(none).not.toContain("takes no text");
    await say("!new First");
    const before = stored(deps);
    expect((await say("!create Other"))[0]).toContain("takes no text");
    expect(deps.tasks.list(true)).toHaveLength(0);
    expect(stored(deps)).toEqual(before);
  });

  test("without taskSettings nothing can be drafted", async () => {
    const { deps, say } = setup();
    for (const text of ["!new X", "!skip", "!back", "!create", "!create X", "!discard", "hello", "!tasks"]) {
      const [reply] = await say(text);
      expect(reply).toContain("matrix.taskSettings");
      expect(reply).not.toContain("!new");
    }
    expect(stored(deps)).toBeUndefined();
    expect(deps.tasks.list(true)).toHaveLength(0);
  });

  test("user text stays on its line and cannot open a code block", async () => {
    const { say, sent } = setup({ taskSettings });
    await say("!new ``` <b>x</b> \u202Eabc @room\n```\ncode");
    await say("```");
    await say("!back");
    await say("```\nmore");
    await say("!create");
    await say("a\u202Eb shortcut", ALICE, "!other:ex.org");
    expect(sent.filter((s) => s.body.startsWith("Created task"))).toHaveLength(2);
    for (const s of sent) {
      expect(s.formatted_body).not.toMatch(/<pre>|<b>/);
      expect(s.body).not.toContain("\u202E");
      expect(s["m.mentions"]).toEqual({ user_ids: [], room: false });
    }
  });
});

describe("answers", () => {
  test.each([
    ["title", "New title", { title: "New title" }],
    ["description", "one\ntwo", { description: "one\ntwo" }],
    ["merge", "Direct", { merge: "direct" }],
    ["merge", "2", { merge: "integration" }],
    ["answers", "me", { interventions: "user" }],
    ["answers", "2", { interventions: "user" }],
    ["automerge", "On", { autoMergeFinal: true }],
    ["automerge", "1", { autoMergeFinal: true }],
    ["parallel", "20", { maxParallelRuns: 20 }],
    ["parallel", "1", { maxParallelRuns: 1 }],
  ])("%s takes %p", async (field, value, expected) => {
    const { deps, say } = setup({ taskSettings });
    await openReview(say);
    expect(await edit(say, field, value)).toContain("✅ ");
    expect(stored(deps)).toMatchObject(expected);
  });

  test.each([
    ["merge", "auto", { merge: "auto" }],
    ["answers", "manager", { interventions: "manager" }],
    ["automerge", "off", { autoMergeFinal: false }],
    ["automerge", "2", { autoMergeFinal: false }],
  ])("%s takes %p over a different default", async (field, value, expected) => {
    const defaults = { merge: "direct", interventions: "user", autoMergeFinal: true, maxParallelRuns: 9 };
    const { deps, say } = setup({ taskSettings: { ...taskSettings, ...defaults } });
    await openReview(say);
    expect(stored(deps)).toMatchObject(defaults);
    await edit(say, field, value);
    expect(stored(deps)).toMatchObject({ ...defaults, ...expected });
  });

  test.each([
    ["description", "x".repeat(20_001), "at most 20000"],
    ["merge", "squash", "2. integration"],
    ["merge", "4", "none of the choices"],
    ["merge", "0", "none of the choices"],
    ["answers", "bob", "2. me"],
    ["automerge", "maybe", "2. off"],
    ["parallel", "0", "1 to 20"],
    ["parallel", "21", "1 to 20"],
    ["parallel", "2.5", "1 to 20"],
    ["repo", "9", "no number 9"],
    ["repo", "nonsense", "owner/name"],
    ["repo", "../x", "owner/name"],
    ["repo", "acme/lib acme/lib", "acme/lib is named more than once"],
    // Also with a local clone, which `TaskSettings` alone would accept twice.
    ["repo", "1 1", "acme/app is named more than once"],
    ["repo", "1 ACME/app", "named more than once"],
    ["repo", ",", "at least one"],
    ["repo", Array.from({ length: 11 }, (_, i) => `acme/r${i}`).join(" "), "at most 10 repositories"],
    ["repo", "gitea:orch/app", "Gitea is not configured"],
    ["repo", "copy:up/lib", "Gitea is not configured"],
  ])("%s refuses %p, says why and asks again", async (field, value, hint) => {
    const { deps, say } = setup({ taskSettings });
    // Copies and Gitea need a configured Gitea.
    expect(await openAt(say, field)).not.toContain("copy:");
    const before = stored(deps);
    const [reply] = await say(value);
    expect(reply).toContain("Not changed");
    expect(reply).toContain(hint);
    expect(reply!.toLowerCase()).toContain(`${FIELDS.indexOf(field) + 1}/8 · ${field}`);
    expect(stored(deps)).toEqual(before);
  });

  test("a title whose further lines are too long for a description is refused", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new");
    expect((await say(`Title\n${"x".repeat(20_001)}`))[0]).toContain("at most 20000");
    expect(stored(deps)).toMatchObject({ title: "", description: "", question: "title" });
  });

  test("repo lists known repositories once; another task's copy is offered as a copy of its upstream", async () => {
    const { deps, say } = setup({ taskSettings }, { gitea: GITEA });
    const copy = `orch/copy-${"0".repeat(26)}-up-lib-0123456789`;
    withRepos(deps, [
      { host: "github", github: "ACME/App" },
      { host: "gitea", github: copy, upstream: "up/lib" },
      { host: "gitea", github: "orch/tools" },
      { host: "gitea", github: "elsewhere/tools" },
      // The same kind of copy, listed without what it is a copy of.
      { host: "gitea", github: `orch/copy-${"1".repeat(26)}-up-other-0123456789` },
    ]);
    const list = await openAt(say, "repo");
    expect(list.match(/^\d+\. \S+/gm)).toEqual(["1. acme/app", "2. copy:up/lib", "3. gitea:orch/tools"]);
    expect(list).not.toContain(copy);
    // Numbers mean the list as shown, also when other repositories became known since.
    withRepos(deps, [{ host: "github", github: "acme/newer" }]);
    await say("2 1");
    expect(stored(deps)!.repos).toEqual([
      { host: "github", github: "up/lib", copy: true },
      { host: "github", github: "acme/app", localPath: "/Users/me/Documents/repo" },
    ]);
    await say("!back");
    expect((await say("gitea:other/x"))[0]).toContain("not in the configured Gitea organization");
    await say("gitea:orch/new");
    expect(stored(deps)!.repos).toEqual([{ host: "gitea", github: "orch/new" }]);
  });

  test("a repository and its copy are separate entries, also from archived tasks, but one choice", async () => {
    const { deps, say } = setup({ taskSettings }, { gitea: GITEA });
    withRepos(deps, [{ host: "gitea", github: "orch/x", upstream: "up/lib" }], { status: "archived" });
    await openAt(say, "repo");
    await say("up/lib");
    expect(stored(deps)!.repos).toEqual([{ host: "github", github: "up/lib" }]);
    withRepos(deps, [{ host: "github", github: "up/lib", localPath: "/c/lib" }], { updatedAt: 1 });
    const [list] = await say("!back");
    expect(list!.match(/^\d+\. \S+/gm)).toEqual(["1. acme/app", "2. copy:up/lib", "3. up/lib"]);
    expect((await say("2 3"))[0]).toContain("named more than once");
  });

  test("a refused number shows a list, and later numbers mean that one", async () => {
    const { deps, say } = setup({ taskSettings });
    await openAt(say, "repo");
    withRepos(deps, [{ host: "github", github: "acme/newer" }]);
    expect((await say("9"))[0]).toContain("2. acme/newer");
    withRepos(deps, [{ host: "github", github: "acme/newest" }], { updatedAt: Date.now() + 60_000 });
    await say("2");
    expect(stored(deps)!.repos).toEqual([{ host: "github", github: "acme/newer" }]);

    offerModels(deps, ["openai/gpt-5", "openai/gpt-5-mini", MODEL]);
    await say("gpt");
    expect((await say("9"))[0]).toContain("3. openai/gpt-5-mini");
    await say("3");
    expect(stored(deps)!.model).toBe("openai/gpt-5-mini");
  });

  test("a repository past the shown list keeps its local clone when named", async () => {
    const { deps, say } = setup({ taskSettings });
    for (let i = 0; i < 40; i++) withRepos(deps, [{ host: "github", github: `acme/r${i}`, localPath: `/c/r${i}` }], { updatedAt: 1000 + i });
    const list = await openAt(say, "repo");
    expect(list.match(/^\d+\. /gm)).toHaveLength(DRAFT_LIST_MAX);
    expect(list).toContain("and 11 more");
    expect(list).not.toContain("acme/r0 ");
    expect((await say("31"))[0]).toContain("no number 31");
    await say("acme/r0");
    expect(stored(deps)!.repos).toEqual([{ host: "github", github: "acme/r0", localPath: "/c/r0" }]);
  });

  test.each([
    ["none", null, "password"],
    ["password", "password", null],
  ])("with auth %s only the local clones of tasks with the new task's owner are used", async (mode, owner, other) => {
    const auth = mode === "none" ? {} : { auth: { mode, username: "admin", password: "correct horse battery", sessionSecret: "s".repeat(32) } };
    const { deps, say } = setup({ taskSettings }, auth);
    const repo = (name: string, localPath?: string) => ({ host: "github" as const, github: `acme/${name}`, ...(localPath ? { localPath } : {}) });
    withRepos(deps, [repo("shared", "/other/shared"), repo("foreign", "/other/foreign")], { createdBy: other, updatedAt: 5 });
    withRepos(deps, [repo("shared")], { createdBy: owner, updatedAt: 4 });
    withRepos(deps, [repo("shared", "/own/shared")], { createdBy: owner, updatedAt: 3 });
    withRepos(deps, [repo("shared", "/own/older"), repo("app", "/own/app")], { createdBy: owner, updatedAt: 2 });
    const list = await openAt(say, "repo");
    expect(list).toContain("2. acme/shared – GitHub, local clone /own/shared\n3. acme/foreign – GitHub, cloned by the runner\n");
    expect(list).not.toContain("/other/");
    await say("acme/shared acme/foreign acme/app");
    // What `taskSettings` says about a repository stands, whatever the tasks have.
    expect(stored(deps)!.repos).toEqual([repo("shared", "/own/shared"), repo("foreign"), repo("app", "/Users/me/Documents/repo")]);
  });

  test("a number of a saved list means the repository, not the local clone saved with it", async () => {
    const { deps, say } = setup({ taskSettings });
    const repo = (name: string, localPath?: string) => ({ host: "github" as const, github: `acme/${name}`, ...(localPath ? { localPath } : {}) });
    withRepos(deps, [repo("foreign", "/other/foreign"), repo("shared", "/other/shared")], { createdBy: "password" });
    withRepos(deps, [repo("shared", "/own/shared")], { createdBy: null });
    await openAt(say, "repo");
    // As a server that still offered every task's clones saved it; no task has "gone" anymore.
    const repoList = [repo("foreign", "/other/foreign"), repo("shared", "/other/shared"), repo("gone", "/other/gone"), repo("app", "/Users/me/Documents/repo")];
    putDraft(deps, JSON.stringify({ ...stored(deps), repoList }));
    await say("1 2 3 4");
    expect(stored(deps)!.repos).toEqual([repo("foreign"), repo("shared", "/own/shared"), repo("gone"), repo("app", "/Users/me/Documents/repo")]);
  });

  test("a stored draft loses another owner's local clone, and keeps one that is still usable", async () => {
    const { deps, say } = setup({ taskSettings });
    const repo = (name: string, localPath?: string) => ({ host: "github" as const, github: `acme/${name}`, ...(localPath ? { localPath } : {}) });
    withRepos(deps, [repo("foreign", "/other/foreign"), repo("shared", "/other/shared")], { createdBy: "password", updatedAt: 5 });
    withRepos(deps, [repo("shared", "/own/shared"), repo("mine", "/own/newer")], { createdBy: null, updatedAt: 4 });
    withRepos(deps, [repo("mine", "/own/older")], { createdBy: null, updatedAt: 3 });
    await openAt(say, "repo");
    const repos = [repo("foreign", "/other/foreign"), repo("shared", "/other/shared"), repo("mine", "/own/older"), repo("app", "/Users/me/Documents/repo")];
    putDraft(deps, JSON.stringify({ ...stored(deps), repos }));
    const [card] = await say("!new");
    expect(card).not.toContain("/other/");
    expect(card).toContain("acme/foreign – GitHub, cloned by the runner");
    const before = new Set(deps.tasks.list(true).map((t) => t.id));
    await say("!create");
    const created = deps.tasks.list(true).find((t) => !before.has(t.id))!;
    expect(created.settings.repos).toEqual([repo("foreign"), repo("shared", "/own/shared"), repo("mine", "/own/older"), repo("app", "/Users/me/Documents/repo")]);
  });

  test("replies show commands and names as code and break up links in prose, as the listings do", async () => {
    const { say, sent } = setup({ taskSettings });
    await say("!new See https://evil.test\nask @bob:ex.org");
    const card = sent.at(-1)!;
    expect(card.formatted_body).toContain("Now: <code>acme/app</code> – GitHub, local clone <code>/Users/me/Documents/repo</code>");
    expect(card.formatted_body).toContain("<code>!create</code> creates the task now");
    for (const text of [card.body, card.formatted_body!]) expect(text).not.toMatch(/https:\/\/evil|@bob:/);
    // A name is copied into commands: nothing invisible may be in it.
    await say("acme/site.js");
    expect(sent.at(-1)!.body).toContain("Repo: acme/site.js – GitHub");
  });

  test("two clones of one repository in taskSettings stay in the draft and reach the task", async () => {
    const repos = ["/c/one", "/c/two"].map((localPath) => ({ host: "github" as const, github: "acme/app", localPath }));
    const { deps, say } = setup({ taskSettings: { ...taskSettings, repos } });
    await say("!new X");
    await say("!create");
    expect(deps.tasks.list(false)[0]!.settings.repos).toEqual(repos);
  });

  test("a very long repository name is shortened in replies", async () => {
    const { say, sent } = setup({ taskSettings }, { gitea: GITEA });
    const name = "y".repeat(30_000);
    await openAt(say, "repo");
    for (const text of [`gitea:other/${name}`, `a/${name} a/${name}`, `acme/${name}`, "!back", "!create"]) {
      const replies = await say(text);
      expect(replies).toHaveLength(1);
      expect(replies[0]!.length).toBeLessThan(3000);
    }
    expect(sent.at(-1)!.body).toContain("Created task");
  });

  test("a copied upstream becomes the new task's own copy", async () => {
    const { deps, say, sent } = setup({ taskSettings }, { gitea: GITEA });
    // No network: the copy only has to be requested.
    const started: string[] = [];
    deps.copies.start = (_task, upstream) => void started.push(upstream);
    await openAt(say, "repo");
    await say("copy:up/lib");
    expect((await say("!create"))[0]).toContain("Repository: copy:up/lib");
    const task = deps.tasks.get(deps.tasks.list(false)[0]!.id)!;
    expect(task.settings.repos[0]).toMatchObject({ host: "gitea", upstream: "up/lib" });
    expect(task.settings.repos[0]!.github).toContain(task.id.toLowerCase());
    expect(started).toEqual(["up/lib"]);
    for (const s of sent) expect(s.body).not.toContain(GITEA.token);
  });

  test("model takes a number, an id or a unique part of one, from online runners", async () => {
    const { deps, say } = setup({ taskSettings });
    offerModels(deps, ["openai/gpt-5", "openai/gpt-5-mini", MODEL]);
    await openReview(say);
    expect((await say("model"))[0]).toContain(`1. ${MODEL} (current)\n2. openai/gpt-5\n3. openai/gpt-5-mini`);
    await say("3");
    expect(stored(deps)!.model).toBe("openai/gpt-5-mini");
    await edit(say, "model", "openai/gpt-5");
    expect(stored(deps)!.model).toBe("openai/gpt-5");
    await edit(say, "model", "SONNET");
    expect(stored(deps)!.model).toBe(MODEL);

    expect(await edit(say, "model", "gpt")).toContain("fits several models");
    expect((await say("llama"))[0]).toContain("Not changed");
    expect((await say("4"))[0]).toContain("no number 4");
    expect(stored(deps)!.model).toBe(MODEL);
    // The numbers are those of the last list, here the narrowed one.
    await say("gpt");
    await say("1");
    expect(stored(deps)!.model).toBe("openai/gpt-5");
  });

  test("a long model list is cut, and a number it did not show is refused", async () => {
    const { deps, say } = setup({ taskSettings });
    offerModels(deps, Array.from({ length: 80 }, (_, i) => `p/model-${100 + i}`));
    const list = await openAt(say, "model");
    expect(list.match(/^\d+\. /gm)).toHaveLength(DRAFT_LIST_MAX);
    expect(list).toContain("and 50 more");
    expect((await say("31"))[0]).toContain("no number 31");
    await say("179");
    expect(stored(deps)!.model).toBe(MODEL);
    await say("model-179");
    expect(stored(deps)!.model).toBe("p/model-179");
  });

  test("with no runner online an exact id is accepted as not checked", async () => {
    const { deps, say } = setup({ taskSettings });
    expect(await openAt(say, "model")).toContain("No online runner");
    for (const bad of ["2", "the good one"]) expect((await say(bad))[0]).toContain("Not changed");
    expect((await say("openai/gpt-5"))[0]).toContain("not checked");
    expect(stored(deps)!.model).toBe("openai/gpt-5");
  });
});

describe("draft errors and durability", () => {
  test("a refused !create keeps the draft, asks for the field at fault and returns to the review", async () => {
    const unusable = setup({ taskSettings: { ...taskSettings, repos: [{ host: "gitea", github: "orch/app" }] } });
    await unusable.say("!new X");
    const [reply] = await unusable.say("!create");
    expect(reply).toContain("Repo: gitea:orch/app: Gitea is not configured");
    expect(reply).toContain("3/8 · Repo");
    // Left as it is, the review names the problem.
    const [review] = await unusable.say("!skip");
    expect(review).toContain("⚠️ Repo: gitea:orch/app: Gitea is not configured");
    expect(review).toContain("Reply 3 to change it");
    expect(review).not.toContain("Ready to create");

    // Refused by `TaskService.create` itself: another task's unfinished copy.
    const { deps, say } = setup({ taskSettings }, { gitea: GITEA });
    await openAt(say, "repo");
    // A name that reads like a model setting of the flow.
    await say(`gitea:orch/copy-${"0".repeat(26)}-acme-harness-0123456789`);
    const [refused] = await say("!create");
    expect(refused).toContain("Repo: Repository orch/copy-");
    expect(refused).toContain("3/8 · Repo");
    expect(deps.tasks.list(true)).toHaveLength(0);
    expect((await say("acme/app"))[0]).toContain("Review");
    await say("!create");
    expect(deps.tasks.list(true)).toHaveLength(1);
  });

  test("a draft survives a restart with its open question; a malformed one counts as none", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new Fix the login\ndetails");
    withRepos(deps, [{ host: "github", github: "acme/lib" }], { status: "archived" });
    await say("!new");
    withRepos(deps, [{ host: "github", github: "acme/newer" }], { status: "archived", updatedAt: Date.now() + 60_000 });
    const sent: string[] = [];
    const restarted = new MatrixService(deps, {
      fetch: (async (_url: unknown, init: RequestInit) => {
        sent.push(String(init.body));
        return Response.json({ event_id: "$x" });
      }) as unknown as typeof fetch,
    });
    await restarted.handleMessage({ roomId: ROOM, eventId: "$after1", sender: ALICE, body: "2", msgtype: "m.text" });
    await restarted.flush();
    expect(sent.join()).toContain("4/8 · Model");
    // The number still means the list shown before the restart.
    expect(stored(deps)!.repos).toEqual([{ host: "github", github: "acme/lib" }]);
    await restarted.handleMessage({ roomId: ROOM, eventId: "$after2", sender: ALICE, body: "!create", msgtype: "m.text" });
    await restarted.flush();
    expect(sent.join()).toContain("Created task");
    expect(deps.tasks.list(false).map((t) => t.title)).toEqual(["Fix the login"]);

    for (const value of ["{not json", '{"title":1}']) {
      await say("!new Again");
      putDraft(deps, value);
      expect((await say("!create"))[0]).toContain("No draft is open");
    }
    expect((await say("!new Fresh"))[0]).toContain("Title: Fresh");
  });

  test("a draft is dropped after 24 hours without a change; repeating a question is none", async () => {
    const { deps, say } = setup({ taskSettings });
    await openAt(say, "repo");
    const nearlyOver = Date.now() - DRAFT_TTL_MS + 60_000;
    putDraft(deps, JSON.stringify({ ...stored(deps), updatedAt: nearlyOver }));
    await say("9");
    await say("!new");
    expect(stored(deps)!.updatedAt).toBe(nearlyOver);
    for (const change of ["acme/lib", "!skip", "!back"]) {
      putDraft(deps, JSON.stringify({ ...stored(deps), updatedAt: nearlyOver }));
      await say(change);
      expect(stored(deps)!.updatedAt).toBeGreaterThan(nearlyOver);
    }

    putDraft(deps, JSON.stringify({ ...stored(deps), updatedAt: Date.now() - DRAFT_TTL_MS }));
    expect((await say("!create"))[0]).toContain("No draft is open");
    // Without the draft the shortcut applies again.
    await say("Something else");
    expect(deps.tasks.list(false).map((t) => t.title)).toEqual(["Something else"]);
  });

  test("the sync loop deletes expired drafts", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new Old");
    putDraft(deps, JSON.stringify({ ...stored(deps), updatedAt: Date.now() - DRAFT_TTL_MS }));
    await say("!new Live", ALICE, "!live:ex.org");
    const idle = Promise.withResolvers<void>();
    let syncs = 0;
    const svc = new MatrixService(deps, {
      fetch: (async (_url: unknown, init: RequestInit) => {
        if (++syncs === 1) return Response.json({ next_batch: "s1" });
        idle.resolve();
        const hang = Promise.withResolvers<Response>();
        init.signal!.addEventListener("abort", () => hang.reject(init.signal!.reason), { once: true });
        return hang.promise;
      }) as unknown as typeof fetch,
    });
    const loop = svc.start();
    await idle.promise;
    svc.stop();
    await loop;
    const keys = deps.db.select().from(schema.matrixState).where(like(schema.matrixState.key, "draft:%")).all().map((r) => r.key);
    expect(keys).toEqual(["draft:!live:ex.org"]);
  });

  test("a redelivered answer, !skip or !back never moves a second question, a redelivered !new and !create act once", async () => {
    const { deps, svc } = setup({ taskSettings });
    const twice = async (eventId: string, body: string): Promise<void> => {
      for (let i = 0; i < 2; i++) await svc.handleMessage({ roomId: ROOM, eventId, sender: ALICE, body, msgtype: "m.text" });
    };
    await twice("$1", "!new X");
    await twice("$2", "detail");
    expect(stored(deps)).toMatchObject({ description: "detail", question: "repo" });
    await twice("$skip1", "!skip");
    await twice("$skip2", "!skip");
    expect(stored(deps)!.question).toBe("merge");
    // Also an answer to the next question.
    await twice("$1st", "1");
    expect(stored(deps)).toMatchObject({ question: "answers", interventions: "manager" });
    await twice("$back", "!back");
    expect(stored(deps)!.question).toBe("merge");
    await twice("$3", "!create");
    // The draft's text again, after the task exists: still handled already.
    await twice("$2", "detail");
    expect(deps.tasks.list(true)).toHaveLength(1);
    expect(deps.tasks.messages(deps.tasks.list(true)[0]!.id).map((m) => m.text)).toEqual(["detail"]);
  });

  test("the draft, the task and the event record commit together", async () => {
    const { deps, svc, say, sent } = setup({ taskSettings });
    await say("!new");
    // The batch comes again after a crash, and only what the transaction stored counts.
    const deliver = (eventId: string, body: string) => svc.handleMessage({ roomId: ROOM, eventId, sender: ALICE, body, msgtype: "m.text" });
    for (const [i, when] of (["before commit", "after commit"] as const).entries()) {
      crash(deps, when);
      await expect(deliver(`$t${i}`, `text ${i}`)).rejects.toThrow("crash");
      await deliver(`$t${i}`, `text ${i}`);
    }
    expect(stored(deps)).toMatchObject({ title: "text 0", description: "text 1", question: "repo" });

    crash(deps, "before commit");
    await expect(deliver("$c", "!create")).rejects.toThrow("crash");
    expect(deps.tasks.list(true)).toHaveLength(0);
    expect(stored(deps)).toBeDefined();
    await svc.flush();
    const before = sent.length;
    crash(deps, "after commit");
    await expect(deliver("$c", "!create")).rejects.toThrow("crash");
    expect(stored(deps)).toBeUndefined();
    await deliver("$c", "!create");
    await svc.flush();
    expect(sent.slice(before)).toEqual([]);
    expect(deps.tasks.list(true)).toHaveLength(1);
    expect(deps.tasks.messages(deps.tasks.list(true)[0]!.id)).toHaveLength(1);
  });

  test.each(["!discard", "Add dark mode"])("%p that committed before a crash does nothing when it comes again", async (body) => {
    const { deps, svc, say, sent } = setup({ taskSettings });
    if (body === "!discard") await say("!new X");
    const before = sent.length;
    const deliver = () => svc.handleMessage({ roomId: ROOM, eventId: "$again", sender: ALICE, body, msgtype: "m.text" });
    crash(deps, "after commit");
    await expect(deliver()).rejects.toThrow("crash");
    await deliver();
    await svc.flush();
    expect(sent.slice(before)).toEqual([]);
    expect(stored(deps)).toBeUndefined();
    // The shortcut's text is the new task's first message, and not also one to its manager.
    expect(deps.tasks.list(true).map((t) => deps.tasks.messages(t.id).map((m) => m.text))).toEqual(body === "!discard" ? [] : [[body]]);
  });
});

describe("model profiles", () => {
  const RULES = { implementation: null, review: null, light: null, pool: null };
  const add = (deps: AppDeps, name: string, over: Partial<ModelProfileBody> = {}, owner: string | null = null) =>
    createModelProfile(deps, owner, { name, managerModel: `p/${name.toLowerCase().replaceAll(" ", "-")}`, ...RULES, ...over });
  const chosen = (deps: AppDeps) => (stored(deps)!.profile as { name: string } | undefined)?.name;
  const only = (deps: AppDeps) => {
    const all = deps.tasks.list(true);
    expect(all).toHaveLength(1);
    return all[0]!;
  };

  test("the default is preselected, !skip keeps it, and the task takes its models", async () => {
    const { deps, say } = setup({ taskSettings: { ...taskSettings, modelPolicy: { ...RULES, implementation: "p/config" } } });
    add(deps, "Other");
    const daily = add(deps, "Daily", { review: "p/rev", pool: ["p/a"] });
    setDefaultModelProfile(deps, null, daily.id);
    offerModels(deps, ["p/daily", "p/a"]);
    const list = await openAt(say, "model");
    expect(list).toContain("1. Other – manager p/other, implementation: manager picks");
    expect(list).toContain("2. Daily (default) (current) – manager p/daily");
    expect(list).toContain("review p/rev");
    const [next] = await say("!skip");
    expect(next).toContain("5/8 · Merge");
    for (let i = 0; i < 3; i++) await say("!skip");
    const [review] = await say("!skip");
    for (const part of ['4. Model: profile "Daily"', "• manager p/daily", "• implementation: manager picks", "• review p/rev", "• light subtasks: manager picks", "picks from: p/a, p/rev", "No online runner offers p/rev"]) {
      expect(review).toContain(part);
    }
    expect(review).not.toMatch(/\b(smol|slow|plan)\b/);
    const [created] = await say("!create");
    expect(created).toContain('Model: profile "Daily"');
    const { settings } = only(deps);
    expect(settings.managerModels).toEqual({ model: "p/daily" });
    expect(settings.modelPolicy).toEqual({ profile: { id: daily.id, name: "Daily" }, ...RULES, review: "p/rev", pool: ["p/a"] });
  });

  test("role groups show per profile and global user guidance shows safely once and is copied into the task snapshot", async () => {
    const { deps, say } = setup({ taskSettings });
    const note = `@room http://x.io ${"x".repeat(90)}`;
    const guidance = [{ model: "p/i1", speed: "fast", capability: note, bestUse: "small edits" }];
    const daily = add(deps, "Guided", {
      implementation: null,
      review: null,
      light: null,
      implementationPool: ["p/i1", "p/i2"],
      reviewPool: null,
      lightPool: ["p/l1"],
      pool: ["p/shared"],
    });
    setModelGuidance(deps, null, guidance);
    setDefaultModelProfile(deps, null, daily.id);
    offerModels(deps, ["p/i1", "p/i2", "p/l1", "p/shared", "p/guided"]);
    const list = await openAt(say, "model");
    expect(list).toContain("1. Guided (default) (current)");
    expect(list).toContain("implementation: manager picks from p/i1, p/i2");
    expect(list).toContain("review: manager picks any model");
    expect(list).toContain("light subtasks: manager picks from p/l1");
    expect(list.match(/model guidance \(shared by all profiles; user observations, not live measurements\):/g)).toHaveLength(1);
    expect(list).toContain("speed: fast");
    expect(list).toContain("best use: small edits");
    expect(list).not.toContain("@room");
    expect(list).not.toContain("http://x.io");
    const [next] = await say("!skip");
    expect(next).toContain("5/8 · Merge");
    for (let i = 0; i < 3; i++) await say("!skip");
    const [review] = await say("!skip");
    expect(review).toContain('4. Model: profile "Guided"');
    expect(review).toContain("• implementation: manager picks from p/i1, p/i2");
    expect(review).toContain("• review: manager picks any model");
    expect(review).toContain("• light subtasks: manager picks from p/l1");
    expect(review.match(/model guidance \(shared by all profiles; user observations, not live measurements\):/g)).toHaveLength(1);
    expect(review).toContain("speed: fast");
    expect(review).toContain("capability: ");
    expect(review).toContain("best use: small edits");
    expect(review).not.toContain("@room");
    expect(review).not.toContain("http://x.io");
    const [created] = await say("!create");
    expect(created).toContain('Model: profile "Guided"');
    const { settings } = only(deps);
    expect(settings.managerModels).toEqual({ model: "p/guided" });
    expect(settings.modelPolicy).toEqual({
      profile: { id: daily.id, name: "Guided" },
      implementation: null,
      review: null,
      light: null,
      pool: ["p/shared"],
      implementationPool: ["p/i1", "p/i2"],
      reviewPool: null,
      lightPool: ["p/l1"],
      modelGuidance: [{ model: "p/i1", speed: "fast", capability: note, bestUse: "small edits" }],
    });
  });

  test("!create attaches the guidance current when the task is created", async () => {
    const { deps, say } = setup({ taskSettings });
    const daily = add(deps, "Daily");
    setDefaultModelProfile(deps, null, daily.id);
    setModelGuidance(deps, null, [{ model: "p/old", speed: "fast" }]);
    await openReview(say);
    const later = [{ model: "p/new", capability: "strong" }];
    setModelGuidance(deps, null, later);
    await say("!create");
    expect(only(deps).settings.modelPolicy?.modelGuidance).toEqual(later);
  });

  test("profile selection shows inherited shared pools and global guidance, and bounds long explicit pools", async () => {
    const { deps, say, sent } = setup({ taskSettings });
    add(deps, "Shared", {
      pool: ["p/shared-a", "p/shared-b"],
    });
    setModelGuidance(deps, null, [{ model: "p/shared-a", speed: "fast", bestUse: "small edits" }]);
    const long = (prefix: string) => Array.from({ length: DRAFT_LIST_MAX }, (_, i) => `${prefix}${String(i).padStart(2, "0")}-${"x".repeat(180)}`);
    add(deps, "Huge", {
      implementationPool: long("p/imp-"),
      reviewPool: long("p/rev-"),
      lightPool: long("p/light-"),
    });
    const before = sent.length;
    const list = await openAt(say, "model");
    expect(list).toContain("1. Shared (default)");
    expect(list).toContain("the manager picks from: p/shared-a, p/shared-b");
    expect(list).toContain("speed: fast");
    expect(list).toContain("best use: small edits");
    expect(list).toContain("2. Huge");
    expect(list).toContain("implementation: manager picks from ");
    expect(list).toContain("and 28 more");
    for (const chunk of sent.slice(before)) {
      expect(chunk.body.length).toBeLessThanOrEqual(CHUNK_MAX);
      expect(Buffer.byteLength(JSON.stringify({ body: chunk.body, formatted_body: chunk.formatted_body }))).toBeLessThanOrEqual(
        CONTENT_MAX_BYTES,
      );
    }
  });

  test("guidance output is bounded in entries and text length", async () => {
    const { deps, say } = setup({ taskSettings });
    add(deps, "Many");
    setModelGuidance(deps, null, [
      { model: "p/long", speed: "s".repeat(120), capability: "c".repeat(120), bestUse: "b".repeat(120) },
      ...Array.from({ length: DRAFT_LIST_MAX }, (_, i) => ({ model: `p/g${i}`, speed: "fast" })),
    ]);
    const list = await openAt(say, "model");
    expect(list).toContain("1. Many");
    expect(list).toContain("… and 1 more");
    expect(list).not.toContain("p/g29");
    expect(list).toContain("p/long");
    expect(list).toContain("s".repeat(120));
    expect(list).not.toContain("b".repeat(120));
  });

  test("global guidance follows a truncated profile list rather than splitting it", async () => {
    const { deps, say, sent } = setup({ taskSettings });
    for (let i = 1; i <= DRAFT_LIST_MAX + 2; i++) add(deps, `Profile ${String(i).padStart(2, "0")}`);
    setModelGuidance(deps, null, [{ model: "p/guided", speed: "fast", bestUse: "small edits" }]);
    const before = sent.length;
    const list = await openAt(say, "model");
    const lastShown = list.indexOf(`${DRAFT_LIST_MAX}. Profile ${DRAFT_LIST_MAX}`);
    const continuation = list.indexOf("… and 2 more; a part of the name finds them.");
    const guidance = list.indexOf("• model guidance (shared by all profiles; user observations, not live measurements):");
    expect(lastShown).toBeGreaterThan(-1);
    expect(continuation).toBeGreaterThan(lastShown);
    expect(guidance).toBeGreaterThan(continuation);
    expect(list).not.toContain(`${DRAFT_LIST_MAX + 1}. Profile`);
    expect(list).toContain("p/guided");
    expect(list).toContain("speed: fast");
    expect(list).toContain("best use: small edits");
    for (const chunk of sent.slice(before)) {
      expect(chunk.body.length).toBeLessThanOrEqual(CHUNK_MAX);
      expect(Buffer.byteLength(JSON.stringify({ body: chunk.body, formatted_body: chunk.formatted_body }))).toBeLessThanOrEqual(
        CONTENT_MAX_BYTES,
      );
    }
  });

  test("picked by number, exact name or unique part; ambiguous, unknown and model ids are refused", async () => {
    const { deps, say } = setup({ taskSettings });
    const ids = ["Fast and cheap", "Fast", "Careful", "Twin", "Twin", "Case", "case"].map((name) => add(deps, name).id);
    const chosenId = () => (stored(deps)!.profile as { id: string }).id;
    offerModels(deps, [MODEL]);
    await openReview(say);
    await edit(say, "model", "3");
    expect(chosen(deps)).toBe("Careful");
    await edit(say, "model", "FAST");
    expect(chosen(deps)).toBe("Fast");
    await edit(say, "model", "cheap");
    expect(chosen(deps)).toBe("Fast and cheap");
    // As written wins over another case; neither as written is ambiguous.
    await edit(say, "model", "case");
    expect(chosenId()).toBe(ids[6]!);
    await edit(say, "model", "Case");
    expect(chosenId()).toBe(ids[5]!);
    expect(await edit(say, "model", "CASE")).toContain("fits several profiles");
    await say("!skip");

    const ambiguous = await edit(say, "model", "as");
    expect(ambiguous).toContain("fits several profiles");
    expect(ambiguous.match(/^\d+\. [^–]+/gm)).toEqual(["1. Fast and cheap (default) ", "2. Fast ", "3. Case (current) ", "4. case "]);
    // Numbers are those of the narrowed list.
    await say("2");
    expect(chosen(deps)).toBe("Fast");
    expect(await edit(say, "model", "Twin")).toContain("fits several profiles");
    await say("2");
    expect(chosenId()).toBe(ids[4]!);
    for (const bad of [MODEL, "nope", "9"]) {
      const reply = bad === MODEL ? await edit(say, "model", bad) : (await say(bad))[0]!;
      expect(reply).toContain("Not changed");
      expect(reply).toContain("7. case");
      if (bad !== "9") expect(reply).toContain("managed on the web Settings page");
    }
    expect(chosenId()).toBe(ids[4]!);
  });

  test("a reply to a list of models picks a profile only by its full name", async () => {
    const { deps, say } = setup({ taskSettings });
    offerModels(deps, ["openai/gpt-5"]);
    await openAt(say, "model");
    add(deps, "Other");
    add(deps, "GPT-5 cheap");
    const [stale] = await say("gpt-5");
    expect(stale).toContain("Not changed");
    expect(stale).toContain("2. GPT-5 cheap");
    expect(chosen(deps)).toBeUndefined();
    // Now the profiles were shown.
    await say("gpt-5");
    expect(chosen(deps)).toBe("GPT-5 cheap");

    await say("!discard");
    for (const profile of deps.db.select().from(schema.modelProfiles).all()) deleteModelProfile(deps, null, profile.id);
    await openAt(say, "model");
    add(deps, "Other");
    add(deps, "Careful");
    await say("careful");
    expect(chosen(deps)).toBe("Careful");
  });

  test("a number sent to a list of models is not a profile's name", async () => {
    const { deps, say } = setup({ taskSettings });
    offerModels(deps, ["a/1", "b/2"]);
    await openAt(say, "model");
    add(deps, "Zero");
    add(deps, "1");
    const [reply] = await say("1");
    expect(reply).toContain("no number 1");
    expect(reply).toContain("2. 1 – ");
    expect(chosen(deps)).toBeUndefined();
    // Now it means the list of profiles.
    await say("1");
    expect(chosen(deps)).toBe("Zero");
  });

  test("a name is copied back as shown, without the marks that reorder text", async () => {
    const { deps, say, sent } = setup({ taskSettings });
    add(deps, "Other");
    add(deps, "Fast\u200e x");
    await openAt(say, "model");
    const shown = /^2\. (.+?) – /m.exec(sent.at(-1)!.body)![1]!;
    expect(shown).toBe("Fast x");
    await say(shown);
    expect(chosen(deps)).toBe("Fast\u200e x");
  });

  test("a model id is refused unless a profile has exactly that name", async () => {
    const { deps, say } = setup({ taskSettings });
    offerModels(deps, ["openai/gpt-5"]);
    add(deps, "Daily");
    const similar = add(deps, "openai/gpt-5 cheap");
    await openReview(say);
    const reply = await edit(say, "model", "OpenAI/GPT-5");
    expect(reply).toContain("is a model");
    expect(reply).toContain("managed on the web Settings page");
    expect(chosen(deps)).toBe("Daily");
    updateModelProfile(deps, null, similar.id, { ...RULES, name: "openai/gpt-5", managerModel: "p/m" });
    await say("openai/gpt-5");
    expect(chosen(deps)).toBe("openai/gpt-5");
  });

  test("a number means the list as last shown", async () => {
    const { deps, say } = setup({ taskSettings });
    const first = add(deps, "One");
    add(deps, "Two");
    await openAt(say, "model");
    deleteModelProfile(deps, null, first.id);
    expect((await say("1"))[0]).toContain("number 1 was deleted");
    // The repeated question showed the new list.
    add(deps, "Three");
    await say("1");
    expect(chosen(deps)).toBe("Two");
  });

  test("!create takes the profile as stored then; a deleted one creates nothing", async () => {
    const { deps, say } = setup({ taskSettings });
    const keep = add(deps, "Keep");
    const gone = add(deps, "Gone");
    await openAt(say, "model");
    await say("Gone");
    deleteModelProfile(deps, null, gone.id);
    const [refused] = await say("!create");
    expect(refused).toContain("not created");
    expect(refused).toContain('the profile "Gone" was deleted');
    expect(refused).toContain("4/8 · Model");
    expect(deps.tasks.list(true)).toHaveLength(0);
    // Left as it is, it stays refused.
    expect((await say("!skip"))[0]).not.toContain("Ready to create");
    await say("!create");
    expect(deps.tasks.list(true)).toHaveLength(0);
    await say("Keep");
    updateModelProfile(deps, null, keep.id, { ...RULES, name: "Renamed", managerModel: "p/new", implementation: "p/impl" });
    await say("!skip");
    await say("!create");
    const { settings } = only(deps);
    expect(settings.managerModels).toEqual({ model: "p/new" });
    expect(settings.modelPolicy).toMatchObject({ profile: { name: "Renamed" }, implementation: "p/impl" });
  });

  test("when all profiles are deleted, a reply to their list is not taken as a model", async () => {
    const { deps, say } = setup({ taskSettings });
    const gone = add(deps, "Gone");
    await openAt(say, "model");
    deleteModelProfile(deps, null, gone.id);
    expect((await say("Gone"))[0]).toContain("no model profiles anymore");
    offerModels(deps, [MODEL, "p/single"]);
    // The draft still holds the deleted profile, so no model is the current one.
    const [refused] = await say("!create");
    expect(refused).toContain(`1. ${MODEL}`);
    expect(refused).not.toContain("(current)");
    await say("p/single");
    await say("!create");
    const { settings } = only(deps);
    expect(settings.managerModels.model).toBe("p/single");
    expect(settings.modelPolicy).toBeUndefined();
  });

  test.each([
    ["none", {}, null, "password"],
    ["password", { auth: { mode: "password", username: "admin", password: "correct horse battery", sessionSecret: "s".repeat(32) } }, "password", null],
    [
      "github",
      {
        publicUrl: "https://orch.example.com",
        auth: { mode: "github", allowedLogins: ["alice"], sessionSecret: "s".repeat(32) },
        github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "cid", clientSecret: "csecret", webhookSecret: "whsec" },
      },
      null,
      "1001",
    ],
  ])("with auth %s only the profiles of the task's owner are offered", async (mode, config, owner, other) => {
    const { deps, say } = setup({ taskSettings }, config, { configured: false, tokenFor: async () => "x" });
    expect(deps.config.auth.mode).toBe(mode as "none");
    add(deps, "Theirs", {}, other);
    add(deps, "Mine", {}, owner);
    const list = await openAt(say, "model");
    expect(list).toContain("1. Mine (default)");
    expect(list).not.toContain("Theirs");
    for (const name of ["Theirs", "2"]) {
      const [reply] = await say(name);
      expect(reply).toContain("Not changed");
      expect(reply).not.toContain("p/theirs");
    }
  });

  test("with password login Matrix copies the password user's global guidance, not the ownerless row", async () => {
    const config = { auth: { mode: "password", username: "admin", password: "correct horse battery", sessionSecret: "s".repeat(32) } };
    const { deps, say } = setup({ taskSettings }, config);
    add(deps, "Daily", {}, PASSWORD_USER_ID);
    const guidance = [{ model: "p/password", speed: "fast" }];
    setModelGuidance(deps, PASSWORD_USER_ID, guidance);
    setModelGuidance(deps, null, [{ model: "p/ownerless", speed: "slow" }]);
    await say("!new Password task");
    await say("!create");
    const { settings } = only(deps);
    expect(settings.modelPolicy?.profile?.name).toBe("Daily");
    expect(settings.modelPolicy?.modelGuidance).toEqual(guidance);
  });

  test("a draft stored without a profile keeps its model until the question is answered", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new Old");
    add(deps, "Daily");
    await say("!create");
    expect(only(deps).settings.managerModels).toEqual(taskSettings.managerModels);
    expect(only(deps).settings.modelPolicy).toBeUndefined();

    await say("!new X");
    const { profile: _, ...old } = stored(deps)!;
    putDraft(deps, JSON.stringify({ ...old, question: "model", modelList: ["p/listed"] }));
    // A number right after the upgrade means the list of models shown before it, never a profile.
    expect((await say("1"))[0]).toContain("Not changed");
    expect(chosen(deps)).toBeUndefined();
    expect((await say("!new"))[0]).toContain(`Now: ${MODEL}`);
    // The old list of models means nothing anymore.
    expect((await say("2"))[0]).toContain("no number 2");
    await say("1");
    expect(chosen(deps)).toBe("Daily");
  });

  test("without profiles the plain-text shortcut takes the config's settings, its model policy included", async () => {
    const { deps, say } = setup({ taskSettings: { ...taskSettings, modelPolicy: { ...RULES, implementation: "p/config" } } });
    await say("Add dark mode");
    expect(only(deps).settings).toEqual(deps.config.matrix!.taskSettings!);
    expect(only(deps).settings.modelPolicy).toEqual({ ...RULES, implementation: "p/config" });
  });

  test("the plain-text shortcut takes the default profile and its current global guidance", async () => {
    const { deps, say } = setup({ taskSettings: { ...taskSettings, modelPolicy: { ...RULES, implementation: "p/config" } } });
    const daily = add(deps, "Daily", { light: "p/light" });
    const guidance = [{ model: "p/guided", speed: "fast" }];
    setModelGuidance(deps, null, guidance);
    const [reply] = await say("Add dark mode");
    expect(reply).toContain('Model: profile "Daily"');
    const { settings } = only(deps);
    expect(settings.managerModels).toEqual({ model: "p/daily", smolModel: "p/light" });
    expect(settings.modelPolicy).toEqual({ profile: { id: daily.id, name: "Daily" }, ...RULES, light: "p/light", modelGuidance: guidance });
    setModelGuidance(deps, null, [{ model: "p/other", capability: "strong" }]);
    expect(only(deps).settings.modelPolicy?.modelGuidance).toEqual(guidance);
  });

  test("Matrix task creation accepts migrated global guidance above 50 entries for a profile", async () => {
    const { deps, say } = setup({ taskSettings });
    add(deps, "Daily");
    const large = Array.from({ length: 51 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" }));
    setModelGuidance(deps, null, large);
    const [reply] = await say("Add dark mode");
    expect(reply).toContain('Created task "Add dark mode"');
    expect(only(deps).settings.modelPolicy?.modelGuidance).toHaveLength(51);
  });

  test("Matrix task creation refuses arbitrary guidance above 50 entries", async () => {
    const { deps, say } = setup({ taskSettings });
    const guidance = Array.from({ length: 51 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" }));
    deps.config.matrix!.taskSettings = {
      ...deps.config.matrix!.taskSettings!,
      modelPolicy: { ...RULES, modelGuidance: guidance },
    };
    const [reply] = await say("Add dark mode");
    expect(reply).toContain("Task rejected:");
    expect(reply).toContain("at most 50 entries");
    expect(deps.tasks.list(false)).toHaveLength(0);
  });

  test("profile names cannot mention anyone or make links, and can be copied back", async () => {
    const { deps, say, sent } = setup({ taskSettings });
    add(deps, "@room http://x.io", { managerModel: "p/m" });
    add(deps, "Other");
    await openAt(say, "model");
    const shown = sent.at(-1)!.body;
    expect(shown).not.toContain("@room");
    expect(shown).not.toContain("http://x.io");
    await say("Other");
    await say("!back");
    await say(/^1\. (.+?) \(default\)/m.exec(shown)![1]!);
    expect(chosen(deps)).toBe("@room http://x.io");
  });
});
