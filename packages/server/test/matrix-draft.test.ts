import { describe, expect, test } from "bun:test";
import type { TaskRepo } from "@orch/protocol";
import { eq, like } from "drizzle-orm";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { MatrixService } from "../src/matrix";
import { DRAFT_LIST_MAX, DRAFT_TTL_MS } from "../src/matrix-draft";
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
  test("!new shows every setting and creates nothing; !create creates the task and binds the room", async () => {
    const { deps, say } = setup({ taskSettings });
    const [card] = await say("!new Fix the login\nIt fails on Safari.\nSee the logs.");
    expect(deps.tasks.list(true)).toHaveLength(0);
    for (const part of [
      "Title: Fix the login",
      "Description: It fails on Safari. See the logs.",
      "Repo: acme/app",
      `Model: ${MODEL}`,
      "smol: anthropic/haiku",
      "plan: openai/gpt-plan",
      "Merge: auto – ",
      "Answers: manager – ",
      "Automerge: off – ",
      "Parallel: 3 – ",
      "!set <field> <value>",
      "!create",
      "!discard",
    ]) {
      expect(card).toContain(part);
    }
    const [created] = await say("!create");
    expect(created).toContain('Created task "Fix the login"');
    expect(created).toContain(`Model: ${MODEL}`);
    const [task] = deps.tasks.list(false);
    expect(deps.tasks.messages(task!.id).map((m) => m.text)).toEqual(["It fails on Safari.\nSee the logs."]);
    expect(task!.settings).toEqual(deps.config.matrix!.taskSettings!);
    expect(deps.db.select().from(schema.matrixRooms).get()).toMatchObject({ roomId: ROOM, taskId: task!.id });
    expect(stored(deps)).toBeUndefined();
    // The draft is gone: plain text goes to the manager again.
    expect(await say("and the logout")).toEqual([]);
    expect(deps.tasks.messages(task!.id)).toHaveLength(2);
  });

  test("!new without a title asks for one; the next text is the title, later ones the description", async () => {
    const { deps, say } = setup({ taskSettings });
    const [card] = await say("!new");
    expect(card).toContain("title: missing. Send it as your next message.\nTo fix: !set title <text>");
    const [refused] = await say("!create");
    expect(refused).toContain("title: missing. Send it as your next message.\nTo fix: !set title <text>");
    expect(stored(deps)).toBeDefined();
    expect((await say("Fix the login"))[0]).toContain("went to the draft: title.");
    expect((await say("first"))[0]).toContain("went to the draft: description.");
    await say("second");
    expect(deps.tasks.list(true)).toHaveLength(0);
    await say("!create");
    const [task] = deps.tasks.list(false);
    expect(task!.title).toBe("Fix the login");
    expect(deps.tasks.messages(task!.id)[0]!.text).toBe("first\n\nsecond");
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
      expect((await say(`!new ${blank}`))[0]).toContain("title: missing");
      const before = stored(deps);
      expect((await say(blank))[0]).toContain("no visible characters");
      expect((await say(`!set title ${blank}`))[0]).toContain("Not changed");
      expect(stored(deps)).toEqual(before);
      expect((await say("!create"))[0]).toContain("title: missing");
      await say("!discard");
    }
    await say("!new \u200B\nReal title\ndetails");
    expect(stored(deps)).toMatchObject({ title: "Real title", description: "details" });
  });

  test("in a bound room text goes to the draft, not to the manager, and other commands keep working", async () => {
    const { deps, svc, say } = setup({ taskSettings });
    const id = addTask(deps, { title: "Old task" });
    svc.bind(ROOM, id);
    expect((await say("!new Next thing"))[0]).toContain('This room follows "Old task"');
    const [reply] = await say("more detail");
    expect(reply).toContain("went to the draft");
    expect(reply).toContain('not sent to the manager of "Old task"');
    expect(deps.tasks.messages(id)).toHaveLength(0);
    expect((await say("!status"))[0]).toContain("Old task");
    expect((await say(`!use ${id}`))[0]).toContain("A draft is open here");
    // Drafts are per room.
    svc.bind("!other:ex.org", id);
    expect(await say("hello", ALICE, "!other:ex.org")).toEqual([]);
    expect(deps.tasks.messages(id)).toHaveLength(1);
    await say("!create");
    expect(deps.db.select().from(schema.matrixRooms).where(eq(schema.matrixRooms.roomId, ROOM)).get()!.taskId).not.toBe(id);
  });

  test("a second !new keeps the open draft; !discard drops it", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new First");
    const before = stored(deps);
    const [reply] = await say("!new Second");
    expect(reply).toContain("already open");
    expect(reply).toContain("Title: First");
    expect(reply).toContain("!discard");
    expect(stored(deps)).toEqual(before);
    expect((await say("!discard"))[0]).toContain('"First"');
    expect(stored(deps)).toBeUndefined();
    expect(deps.tasks.list(true)).toHaveLength(0);
    for (const cmd of ["!discard", "!create", "!set merge auto"]) expect((await say(cmd))[0]).toContain("No draft is open");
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
    for (const text of ["!new X", "!set merge auto", "!create", "!create X", "!discard", "hello", "!tasks"]) {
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
    await say("!set merge ```");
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

describe("!set", () => {
  test("alone shows all fields with their allowed values", async () => {
    const { say } = setup({ taskSettings });
    await say("!new X");
    const [all] = await say("!set");
    for (const f of ["title", "description", "repo", "model", "merge", "answers", "automerge", "parallel"]) expect(all).toContain(`!set ${f}`);
    // Copies and Gitea need a configured Gitea.
    expect(all).not.toContain("copy:");
    expect((await say("!set colour red"))[0]).toContain("Fields: title, description");
  });

  const valid: [string, Record<string, unknown>][] = [
    ["title New title", { title: "New title" }],
    ["description one\ntwo", { description: "one\ntwo" }],
    ["merge Direct", { merge: "direct" }],
    ["merge integration", { merge: "integration" }],
    ["answers me", { interventions: "user" }],
    ["automerge on", { autoMergeFinal: true }],
    ["parallel 20", { maxParallelRuns: 20 }],
  ];
  test.each(valid)("!set %s", async (args, expected) => {
    const { deps, say } = setup({ taskSettings });
    await say("!new X\nold description");
    expect((await say(`!set ${args}`))[0]).toContain("Draft changed");
    expect(stored(deps)).toMatchObject(expected);
  });

  test.each([
    ["merge auto", { merge: "auto" }],
    ["answers manager", { interventions: "manager" }],
    ["automerge off", { autoMergeFinal: false }],
    ["parallel 1", { maxParallelRuns: 1 }],
  ])("!set %s changes a different default", async (args, expected) => {
    const defaults = { merge: "direct", interventions: "user", autoMergeFinal: true, maxParallelRuns: 9 };
    const { deps, say } = setup({ taskSettings: { ...taskSettings, ...defaults } });
    await say("!new X");
    expect(stored(deps)).toMatchObject(defaults);
    expect((await say(`!set ${args}`))[0]).toContain("Draft changed");
    expect(stored(deps)).toMatchObject({ ...defaults, ...expected });
  });

  const invalid: [string, string][] = [
    [`title ${"x".repeat(201)}`, "at most 200"],
    ["title a\nb", "one line"],
    [`description ${"x".repeat(20_001)}`, "at most 20000"],
    ["merge squash", "• integration"],
    ["answers bob", "• me"],
    ["automerge maybe", "• off"],
    ["parallel 0", "1 to 20"],
    ["parallel 21", "1 to 20"],
    ["parallel 2.5", "1 to 20"],
    ["repo 9", "Known repositories"],
    ["repo nonsense", "owner/name"],
    ["repo ../x", "owner/name"],
    ["repo acme/lib acme/lib", "acme/lib is named more than once"],
    // Also with a local clone, which `TaskSettings` alone would accept twice.
    ["repo 1 1", "acme/app is named more than once"],
    ["repo 1 ACME/app", "named more than once"],
    ["repo ,", "at least one"],
    [`repo ${Array.from({ length: 11 }, (_, i) => `acme/r${i}`).join(" ")}`, "at most 10 repositories"],
    ["repo gitea:orch/app", "Gitea is not configured"],
    ["repo copy:up/lib", "Gitea is not configured"],
  ];
  test.each(invalid)("!set %p is refused with what is allowed", async (args, hint) => {
    const { deps, say } = setup({ taskSettings });
    await say("!new X");
    const before = stored(deps);
    const [reply] = await say(`!set ${args}`);
    expect(reply).toContain("Not changed");
    expect(reply).toContain(hint);
    expect(stored(deps)).toMatchObject(before!);
  });

  test("the description limit also holds for added text", async () => {
    const { deps, say } = setup({ taskSettings });
    await say(`!new X\n${"x".repeat(19_990)}`);
    const before = stored(deps);
    expect((await say("more than ten characters"))[0]).toContain("does not fit");
    expect(stored(deps)).toEqual(before);
  });

  test("the chosen settings reach the task; the others come from taskSettings", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new X");
    for (const args of ["merge direct", "answers me", "automerge on", "parallel 7", "repo acme/lib, acme/app", "model openai/other"]) await say(`!set ${args}`);
    await say("!create");
    expect(deps.tasks.list(false)[0]!.settings).toEqual({
      repos: [{ host: "github", github: "acme/lib" }, { host: "github", github: "acme/app", localPath: "/Users/me/Documents/repo" }],
      merge: "direct",
      interventions: "user",
      autoMergeFinal: true,
      maxParallelRuns: 7,
      managerModels: { ...taskSettings.managerModels, model: "openai/other" },
      allowNetworkModes: ["gateway_only", "allowlist"],
    });
  });

  test("!set repo lists known repositories once; another task's copy is offered as a copy of its upstream", async () => {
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
    await say("!new X");
    const [list] = await say("!set repo");
    expect(list!.match(/^\d+\. \S+/gm)).toEqual(["1. acme/app", "2. copy:up/lib", "3. gitea:orch/tools"]);
    expect(list).not.toContain(copy);
    // Numbers mean the list as shown, also when other repositories became known since.
    withRepos(deps, [{ host: "github", github: "acme/newer" }]);
    await say("!set repo 2 1");
    expect(stored(deps)!.repos).toEqual([
      { host: "github", github: "up/lib", copy: true },
      { host: "github", github: "acme/app", localPath: "/Users/me/Documents/repo" },
    ]);
    expect((await say("!set repo gitea:other/x"))[0]).toContain("not in the configured Gitea organization");
    await say("!set repo gitea:orch/new");
    expect(stored(deps)!.repos).toEqual([{ host: "gitea", github: "orch/new" }]);
  });

  test("a repository and its copy are separate entries, also from archived tasks, but one choice", async () => {
    const { deps, say } = setup({ taskSettings }, { gitea: GITEA });
    withRepos(deps, [{ host: "gitea", github: "orch/x", upstream: "up/lib" }], { status: "archived" });
    await say("!new X");
    await say("!set repo up/lib");
    expect(stored(deps)!.repos).toEqual([{ host: "github", github: "up/lib" }]);
    withRepos(deps, [{ host: "github", github: "up/lib", localPath: "/c/lib" }], { updatedAt: 1 });
    const [list] = await say("!set repo");
    expect(list!.match(/^\d+\. \S+/gm)).toEqual(["1. acme/app", "2. copy:up/lib", "3. up/lib"]);
    expect((await say("!set repo 2 3"))[0]).toContain("named more than once");
  });

  test("a refused number shows a list, and later numbers mean that one", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new X");
    await say("!set repo");
    withRepos(deps, [{ host: "github", github: "acme/newer" }]);
    expect((await say("!set repo 9"))[0]).toContain("2. acme/newer");
    withRepos(deps, [{ host: "github", github: "acme/newest" }], { updatedAt: Date.now() + 60_000 });
    await say("!set repo 2");
    expect(stored(deps)!.repos).toEqual([{ host: "github", github: "acme/newer" }]);

    offerModels(deps, ["openai/gpt-5", "openai/gpt-5-mini", MODEL]);
    await say("!set model gpt");
    expect((await say("!set model 9"))[0]).toContain("3. openai/gpt-5-mini");
    await say("!set model 3");
    expect(stored(deps)!.model).toBe("openai/gpt-5-mini");
  });

  test("a repository past the shown list keeps its local clone when named", async () => {
    const { deps, say } = setup({ taskSettings });
    for (let i = 0; i < 40; i++) withRepos(deps, [{ host: "github", github: `acme/r${i}`, localPath: `/c/r${i}` }], { updatedAt: 1000 + i });
    await say("!new X");
    const [list] = await say("!set repo");
    expect(list!.match(/^\d+\. /gm)).toHaveLength(DRAFT_LIST_MAX);
    expect(list).toContain("and 11 more");
    expect(list).not.toContain("acme/r0 ");
    await say("!set repo acme/r0");
    expect(stored(deps)!.repos).toEqual([{ host: "github", github: "acme/r0", localPath: "/c/r0" }]);
    expect((await say("!set repo 31"))[0]).toContain("no number 31");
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
    await say("!new X");
    const [list] = await say("!set repo");
    expect(list).toContain("2. acme/shared – GitHub, local clone /own/shared\n3. acme/foreign – GitHub, cloned by the runner\n");
    expect(list).not.toContain("/other/");
    await say("!set repo acme/shared acme/foreign acme/app");
    // What `taskSettings` says about a repository stands, whatever the tasks have.
    expect(stored(deps)!.repos).toEqual([repo("shared", "/own/shared"), repo("foreign"), repo("app", "/Users/me/Documents/repo")]);
  });

  test("a number of a saved list means the repository, not the local clone saved with it", async () => {
    const { deps, say } = setup({ taskSettings });
    const repo = (name: string, localPath?: string) => ({ host: "github" as const, github: `acme/${name}`, ...(localPath ? { localPath } : {}) });
    withRepos(deps, [repo("foreign", "/other/foreign"), repo("shared", "/other/shared")], { createdBy: "password" });
    withRepos(deps, [repo("shared", "/own/shared")], { createdBy: null });
    await say("!new X");
    // As a server that still offered every task's clones saved it; no task has "gone" anymore.
    const repoList = [repo("foreign", "/other/foreign"), repo("shared", "/other/shared"), repo("gone", "/other/gone"), repo("app", "/Users/me/Documents/repo")];
    putDraft(deps, JSON.stringify({ ...stored(deps), repoList }));
    await say("!set repo 1 2 3 4");
    expect(stored(deps)!.repos).toEqual([repo("foreign"), repo("shared", "/own/shared"), repo("gone"), repo("app", "/Users/me/Documents/repo")]);
  });

  test("a stored draft loses another owner's local clone, and keeps one that is still usable", async () => {
    const { deps, say } = setup({ taskSettings });
    const repo = (name: string, localPath?: string) => ({ host: "github" as const, github: `acme/${name}`, ...(localPath ? { localPath } : {}) });
    withRepos(deps, [repo("foreign", "/other/foreign"), repo("shared", "/other/shared")], { createdBy: "password", updatedAt: 5 });
    withRepos(deps, [repo("shared", "/own/shared"), repo("mine", "/own/newer")], { createdBy: null, updatedAt: 4 });
    withRepos(deps, [repo("mine", "/own/older")], { createdBy: null, updatedAt: 3 });
    await say("!new X");
    const repos = [repo("foreign", "/other/foreign"), repo("shared", "/other/shared"), repo("mine", "/own/older"), repo("app", "/Users/me/Documents/repo")];
    putDraft(deps, JSON.stringify({ ...stored(deps), repos }));
    const [card] = await say("!set");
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
    expect(card.formatted_body).toContain("Repo: <code>acme/app</code> – GitHub, local clone <code>/Users/me/Documents/repo</code>");
    expect(card.formatted_body).toContain("<code>!create</code> – create the task");
    for (const text of [card.body, card.formatted_body!]) expect(text).not.toMatch(/https:\/\/evil|@bob:/);
    // A name is copied into commands: nothing invisible may be in it.
    await say("!set repo acme/site.js");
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
    await say("!new X");
    for (const text of [`!set repo acme/${name}`, "!set", `!set repo gitea:other/${name}`, `!set repo a/${name} a/${name}`, "!create"]) {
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
    await say("!new X");
    await say("!set repo copy:up/lib");
    expect((await say("!create"))[0]).toContain("Repository: copy:up/lib");
    const task = deps.tasks.get(deps.tasks.list(false)[0]!.id)!;
    expect(task.settings.repos[0]).toMatchObject({ host: "gitea", upstream: "up/lib" });
    expect(task.settings.repos[0]!.github).toContain(task.id.toLowerCase());
    expect(started).toEqual(["up/lib"]);
    for (const s of sent) expect(s.body).not.toContain(GITEA.token);
  });

  test("!set model takes a number, an id or a unique part of one, from online runners", async () => {
    const { deps, say } = setup({ taskSettings });
    offerModels(deps, ["openai/gpt-5", "openai/gpt-5-mini", MODEL]);
    await say("!new X");
    const [list] = await say("!set model");
    expect(list).toContain(`1. ${MODEL} (current)\n2. openai/gpt-5\n3. openai/gpt-5-mini`);
    await say("!set model 3");
    expect(stored(deps)!.model).toBe("openai/gpt-5-mini");
    await say("!set model openai/gpt-5");
    expect(stored(deps)!.model).toBe("openai/gpt-5");
    await say("!set model SONNET");
    expect(stored(deps)!.model).toBe(MODEL);

    expect((await say("!set model gpt"))[0]).toContain("fits several models");
    expect((await say("!set model llama"))[0]).toContain("Not changed");
    expect((await say("!set model 4"))[0]).toContain("no number 4");
    expect(stored(deps)!.model).toBe(MODEL);
    // The numbers are those of the last list, here the narrowed one.
    await say("!set model gpt");
    await say("!set model 1");
    expect(stored(deps)!.model).toBe("openai/gpt-5");
  });

  test("a long model list is cut, and a number it did not show is refused", async () => {
    const { deps, say } = setup({ taskSettings });
    offerModels(deps, Array.from({ length: 80 }, (_, i) => `p/model-${100 + i}`));
    await say("!new X");
    const [list] = await say("!set model");
    expect(list!.match(/^\d+\. /gm)).toHaveLength(DRAFT_LIST_MAX);
    expect(list).toContain("and 50 more");
    expect((await say("!set model 31"))[0]).toContain("no number 31");
    await say("!set model 179");
    expect(stored(deps)!.model).toBe(MODEL);
    await say("!set model model-179");
    expect(stored(deps)!.model).toBe("p/model-179");
  });

  test("with no runner online an exact id is accepted as not checked", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new X");
    expect((await say("!set model"))[0]).toContain("No online runner");
    expect((await say("!set model openai/gpt-5"))[0]).toContain("not checked");
    expect(stored(deps)!.model).toBe("openai/gpt-5");
    for (const bad of ["2", "the good one"]) expect((await say(`!set model ${bad}`))[0]).toContain("Not changed");
    expect(stored(deps)!.model).toBe("openai/gpt-5");
  });
});

describe("draft errors and durability", () => {
  test("a refused !create names the field and its command and keeps the draft", async () => {
    const unusable = setup({ taskSettings: { ...taskSettings, repos: [{ host: "gitea", github: "orch/app" }] } });
    await unusable.say("!new X");
    const [reply] = await unusable.say("!create");
    expect(reply).toContain("repo: gitea:orch/app: Gitea is not configured");
    expect(reply).toContain("!set repo");
    expect(stored(unusable.deps)).toBeDefined();

    // Refused by `TaskService.create` itself: another task's unfinished copy.
    const { deps, say } = setup({ taskSettings }, { gitea: GITEA });
    await say("!new X");
    // A name that reads like a model setting of the flow.
    await say(`!set repo gitea:orch/copy-${"0".repeat(26)}-acme-harness-0123456789`);
    const [refused] = await say("!create");
    expect(refused).toContain("repo: Repository orch/copy-");
    expect(refused).toContain("To fix: !set repo");
    expect(deps.tasks.list(true)).toHaveLength(0);
    await say("!set repo acme/app");
    await say("!create");
    expect(deps.tasks.list(true)).toHaveLength(1);
  });

  test("a draft survives a restart; a malformed one counts as none", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new Fix the login");
    const sent: string[] = [];
    const restarted = new MatrixService(deps, {
      fetch: (async (_url: unknown, init: RequestInit) => {
        sent.push(String(init.body));
        return Response.json({ event_id: "$x" });
      }) as unknown as typeof fetch,
    });
    await restarted.handleMessage({ roomId: ROOM, eventId: "$after", sender: ALICE, body: "!create", msgtype: "m.text" });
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

  test("a draft is dropped after 24 hours without a change; showing a list is none", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("!new Fix the login");
    const nearlyOver = Date.now() - DRAFT_TTL_MS + 60_000;
    putDraft(deps, JSON.stringify({ ...stored(deps), updatedAt: nearlyOver }));
    await say("!set repo");
    expect(stored(deps)!.updatedAt).toBe(nearlyOver);
    for (const change of ["!set parallel 4", "more detail"]) {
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

  test("redelivered text is added once, a redelivered !new and !create act once", async () => {
    const { deps, svc } = setup({ taskSettings });
    const twice = async (eventId: string, body: string): Promise<void> => {
      for (let i = 0; i < 2; i++) await svc.handleMessage({ roomId: ROOM, eventId, sender: ALICE, body, msgtype: "m.text" });
    };
    await twice("$1", "!new X");
    await twice("$2", "detail");
    expect(stored(deps)!.description).toBe("detail");
    await twice("$3", "!create");
    // The draft's text again, after the task exists: still handled already.
    await twice("$2", "detail");
    expect(deps.tasks.list(true)).toHaveLength(1);
    expect(deps.tasks.messages(deps.tasks.list(true)[0]!.id).map((m) => m.text)).toEqual(["detail"]);
  });

  test("the draft, the task and the event record commit together", async () => {
    const { deps, svc, say, sent } = setup({ taskSettings });
    await say("!new X");
    // The batch comes again after a crash, and only what the transaction stored counts.
    const deliver = (eventId: string, body: string) => svc.handleMessage({ roomId: ROOM, eventId, sender: ALICE, body, msgtype: "m.text" });
    for (const [i, when] of (["before commit", "after commit"] as const).entries()) {
      crash(deps, when);
      await expect(deliver(`$t${i}`, `text ${i}`)).rejects.toThrow("crash");
      await deliver(`$t${i}`, `text ${i}`);
    }
    expect(stored(deps)!.description).toBe("text 0\n\ntext 1");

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
