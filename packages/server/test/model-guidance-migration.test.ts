import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { MODEL_GUIDANCE_MAX, ModelGuidance, ModelGuidanceList, type ModelPolicy, taskModelsOf } from "@orch/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, createDeps } from "../src/app";
import { parseServerConfig } from "../src/config";
import { createDb, schema } from "../src/db";
import { getLegacyModelGuidance, getModelGuidance, setModelGuidance } from "../src/model-guidance-ops";
import { consolidateModelGuidance, migrateModelGuidance } from "../src/model-guidance-migration";
import { createModelProfile, listModelProfiles } from "../src/model-profile-ops";
import { runUserTool } from "../src/user-tools";
import { CUT_MARK, RESULT_MAX } from "../src/user-tools/bounded";
import { taskRow } from "../src/rows";
import { OVERSIZED_GUIDANCE_COUNT, testDeps } from "./helpers";

/** Creates a database at `path` as the server version whose last migration was number `last` left it. */
function oldDb(dir: string, path: string, last: number): Database {
  const folder = join(dir, "drizzle");
  cpSync(join(import.meta.dir, "../drizzle"), folder, { recursive: true });
  const journalFile = join(folder, "meta/_journal.json");
  const journal: { entries: { idx: number }[] } = JSON.parse(readFileSync(journalFile, "utf8"));
  writeFileSync(journalFile, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= last) }));
  const sqlite = new Database(path, { create: true, strict: true });
  migrate(drizzle({ client: sqlite }), { migrationsFolder: folder });
  return sqlite;
}

describe("consolidateModelGuidance", () => {
  test("merges multiple profiles deterministically, keeps short conflicts, and marks long conflicts with a count", () => {
    const profiles = [
      { profile: { modelGuidance: [{ model: "p/a", speed: "fast" }, { model: "p/b", capability: "strong" }] } },
      {
        profile: {
          modelGuidance: [
            { model: "p/a", speed: "slow", capability: "ok" },
            { model: "p/c", speed: "x".repeat(100) },
          ],
        },
      },
      { profile: { modelGuidance: [{ model: "p/c", speed: "y".repeat(100), bestUse: "tests" }] } },
    ];
    const first = consolidateModelGuidance(profiles);
    expect(first).toEqual([
      { model: "p/a", speed: "fast; slow", capability: "ok" },
      { model: "p/b", capability: "strong" },
      { model: "p/c", speed: expect.stringContaining("(+1 more)"), bestUse: "tests" },
    ]);
    expect(first[2]!.speed!.length).toBeLessThanOrEqual(120);
    expect(first[2]!.speed).toContain("x".repeat(10));
    expect(first[2]!.speed).toContain("(+1 more)");
    expect(consolidateModelGuidance(profiles)).toEqual(first);
    expect(consolidateModelGuidance([{ profile: {} }])).toEqual([]);
  });

  test("counts non-array legacy guidance as invalid and warns instead of dropping it silently", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        consolidateModelGuidance([
          { profile: { modelGuidance: "corrupt" } },
          { profile: { modelGuidance: { model: "p/obj", speed: "fast" } } },
          { profile: { modelGuidance: null } },
          { profile: { modelGuidance: [{ model: "p/a", speed: "fast" }] } },
        ]),
      ).toEqual([{ model: "p/a", speed: "fast" }]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("ignored 3 invalid legacy guidance");
    } finally {
      warn.mockRestore();
    }
  });

  test("keeps every distinct model when several legacy profiles together exceed the global write limit", () => {
    const first = Array.from({ length: 30 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" }));
    const second = Array.from({ length: 25 }, (_, i) => ({
      model: `p/m${29 + i}`,
      speed: i === 0 ? "slow" : "fast",
    }));
    const merged = consolidateModelGuidance([{ profile: { modelGuidance: first } }, { profile: { modelGuidance: second } }]);
    expect(merged).toHaveLength(54);
    expect(merged.map((entry) => entry.model)).toEqual(Array.from({ length: 54 }, (_, i) => `p/m${i}`));
    expect(merged[29]).toEqual({ model: "p/m29", speed: "fast; slow" });
    expect(merged[53]).toEqual({ model: "p/m53", speed: "fast" });
  });
});

describe("legacy per-profile guidance migration", () => {
  test("merges legacy notes into an existing global row, combining conflicts and preserving existing order", () => {
    const db = createDb(":memory:");
    try {
      setModelGuidance({ db }, "alice", [{ model: "p/a", speed: "global" }]);
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      db.$client
        .query("INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          "p1",
          "alice",
          JSON.stringify({
            ...base,
            modelGuidance: [
              { model: "p/a", speed: "legacy", capability: "strong" },
              { model: "p/b", speed: "fast" },
            ],
          }),
          1,
          1,
          1,
        );
      migrateModelGuidance(db);
      expect(getModelGuidance({ db }, "alice")).toEqual([
        { model: "p/a", speed: "global; legacy", capability: "strong" },
        { model: "p/b", speed: "fast" },
      ]);
      expect(getLegacyModelGuidance({ db }, "alice")).toEqual([
        {
          profileId: "p1",
          guidance: [
            { model: "p/a", speed: "legacy", capability: "strong" },
            { model: "p/b", speed: "fast" },
          ],
          createdAt: 1,
          updatedAt: expect.any(Number),
        },
      ]);
      expect(db.select().from(schema.modelProfiles).get()!.profile).not.toHaveProperty("modelGuidance");
    } finally {
      db.$client.close();
    }
  });

  test("skips malformed non-object profile JSON without crashing migration", () => {
    const db = createDb(":memory:");
    try {
      const insertProfile = db.$client.query(
        "INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      insertProfile.run("null1", null, "null", 1, 1, 1);
      expect(() => migrateModelGuidance(db)).not.toThrow();

      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      insertProfile.run(
        "a1",
        null,
        JSON.stringify({ ...base, modelGuidance: [{ model: "p/a", speed: "fast" }] }),
        0,
        2,
        2,
      );
      expect(() => migrateModelGuidance(db)).not.toThrow();
      expect(getModelGuidance({ db }, null)).toEqual([{ model: "p/a", speed: "fast" }]);
      expect(db.select().from(schema.modelProfiles).all().find((row) => row.id === "null1")!.profile).toBeNull();
      expect(getLegacyModelGuidance({ db }, null).map((row) => row.profileId)).toEqual(["a1"]);
    } finally {
      db.$client.close();
    }
  });

  test("uses the same tie order for consolidation and legacy recovery, so kept notes follow the listed profile order", () => {
    const db = createDb(":memory:");
    try {
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      const insertProfile = db.$client.query(
        "INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const x = "x".repeat(100);
      const y = "y".repeat(100);
      // Same createdAt; rowid follows insertion (b1 before a1), while the legacy list order is by profile id (a1, b1).
      insertProfile.run("b1", null, JSON.stringify({ ...base, modelGuidance: [{ model: "p/a", speed: y }] }), 1, 5, 5);
      insertProfile.run("a1", null, JSON.stringify({ ...base, name: "P2", modelGuidance: [{ model: "p/a", speed: x }] }), 0, 5, 5);
      migrateModelGuidance(db);

      const legacy = getLegacyModelGuidance({ db }, null);
      expect(legacy.map((row) => row.profileId)).toEqual(["a1", "b1"]);
      expect(getModelGuidance({ db }, null)).toEqual([{ model: "p/a", speed: `${x}; … (+1 more)` }]);
    } finally {
      db.$client.close();
    }
  });

  test("migration warns about malformed non-array legacy guidance while preserving its raw value in the legacy record", () => {
    const db = createDb(":memory:");
    try {
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      db.$client
        .query("INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("m1", null, JSON.stringify({ ...base, modelGuidance: "not an array" }), 1, 1, 1);
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        migrateModelGuidance(db);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid legacy guidance"));
      } finally {
        warn.mockRestore();
      }
      expect(getModelGuidance({ db }, null)).toEqual([]);
      expect(getLegacyModelGuidance({ db }, null)).toEqual([
        { profileId: "m1", guidance: "not an array", createdAt: 1, updatedAt: expect.any(Number) },
      ]);
      expect(db.select().from(schema.modelProfiles).get()!.profile).not.toHaveProperty("modelGuidance");
    } finally {
      db.$client.close();
    }
  });

  test("preserves full long conflicting legacy notes in the legacy record, REST API and user tool", async () => {
    const db = createDb(":memory:");
    try {
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      const longX = "x".repeat(100);
      const longY = "y".repeat(100);
      const insertProfile = db.$client.query(
        "INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      insertProfile.run("a1", null, JSON.stringify({ ...base, modelGuidance: [{ model: "p/a", speed: longX }] }), 1, 1, 1);
      insertProfile.run("a2", null, JSON.stringify({ ...base, name: "P2", modelGuidance: [{ model: "p/a", speed: longY }] }), 0, 2, 2);
      insertProfile.run("b1", "alice", JSON.stringify({ ...base, modelGuidance: [{ model: "p/b", speed: "alice" }] }), 1, 3, 3);
      migrateModelGuidance(db);

      const merged = getModelGuidance({ db }, null);
      expect(merged).toEqual([{ model: "p/a", speed: expect.stringContaining("(+1 more)") }]);
      const legacy = getLegacyModelGuidance({ db }, null);
      expect(legacy).toEqual([
        { profileId: "a1", guidance: [{ model: "p/a", speed: longX }], createdAt: 1, updatedAt: expect.any(Number) },
        { profileId: "a2", guidance: [{ model: "p/a", speed: longY }], createdAt: 2, updatedAt: expect.any(Number) },
      ]);
      expect(JSON.stringify(legacy)).toContain(longX);
      expect(JSON.stringify(legacy)).toContain(longY);
      expect(getLegacyModelGuidance({ db }, "alice")).toHaveLength(1);
      expect(getLegacyModelGuidance({ db }, "bob")).toEqual([]);

      const deps = createDeps(parseServerConfig({ dataDir: "/nonexistent" }, "/"), {
        db,
        webDist: "/nonexistent/dist",
        builtinThemesDir: "/nonexistent/themes",
      });
      const app = createApp(deps);
      const res = await app.request("/api/model-guidance/legacy");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ items: legacy, more: false });
      const after = await app.request("/api/model-guidance/legacy?after=a1");
      expect(after.status).toBe(200);
      expect(await after.json()).toEqual({ items: [legacy[1]], more: false });
      expect((await app.request("/api/model-guidance/legacy?after=missing")).status).toBe(400);
      const tool = await runUserTool({ deps, user: null }, "get_model_guidance", {});
      expect(tool.ok).toBe(true);
      if (!tool.ok) throw new Error(tool.error);
      expect(JSON.parse(tool.text)).toEqual({ guidance: merged });
      const legacyTool = await runUserTool({ deps, user: null }, "list_legacy_model_guidance", {});
      expect(legacyTool.ok).toBe(true);
      if (!legacyTool.ok) throw new Error(legacyTool.error);
      expect(JSON.parse(legacyTool.text)).toEqual({ legacy, more: false });
      const legacyPage = await runUserTool({ deps, user: null }, "list_legacy_model_guidance", { after: "a1" });
      expect(legacyPage.ok).toBe(true);
      if (!legacyPage.ok) throw new Error(legacyPage.error);
      expect(JSON.parse(legacyPage.text)).toEqual({ legacy: [legacy[1]], more: false });
      migrateModelGuidance(db);
      expect(getLegacyModelGuidance({ db }, null)).toEqual(legacy);
    } finally {
      db.$client.close();
    }
  });

  test("bounds large malformed legacy values in REST and tools while read_text recovers the exact value", async () => {
    const db = createDb(":memory:");
    try {
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      const huge = `legacy-${"z".repeat(20_000)}`;
      db.$client
        .query("INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("huge1", null, JSON.stringify({ ...base, modelGuidance: huge }), 1, 1, 1);
      migrateModelGuidance(db);
      expect(getLegacyModelGuidance({ db }, null)[0]!.guidance).toBe(huge);
      const deps = createDeps(parseServerConfig({ dataDir: "/nonexistent" }, "/"), {
        db,
        webDist: "/nonexistent/dist",
        builtinThemesDir: "/nonexistent/themes",
      });
      const app = createApp(deps);
      const res = await app.request("/api/model-guidance/legacy");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: { profileId: string; guidance: unknown }[]; more: boolean };
      expect(body.more).toBe(false);
      expect(typeof body.items[0]!.guidance).toBe("string");
      const restGuidance = body.items[0]!.guidance as string;
      expect(restGuidance).toContain("[[orch-cut");
      expect(JSON.stringify(body).length).toBeLessThan(5_000);
      const normal = await runUserTool({ deps, user: null }, "get_model_guidance", {});
      expect(normal.ok).toBe(true);
      if (!normal.ok) throw new Error(normal.error);
      expect(JSON.parse(normal.text)).toEqual({ guidance: [] });
      expect(normal.text).not.toContain("legacy-zzzz");
      const listed = await runUserTool({ deps, user: null }, "list_legacy_model_guidance", {});
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error(listed.error);
      const page = JSON.parse(listed.text) as { legacy: { profileId: string; guidance: unknown }[]; more: boolean };
      expect(page.more).toBe(false);
      expect(page.legacy[0]!.profileId).toBe("huge1");
      const shown = page.legacy[0]!.guidance as string;
      const at = shown.lastIndexOf("[[orch-cut");
      expect(at).toBeGreaterThan(0);
      const marker = /read_text (\{.*\})\]\]$/s.exec(shown.slice(at));
      if (!marker) throw new Error(`unreadable marker: ${shown.slice(at)}`);
      const args = JSON.parse(marker[1]!) as { source: string; pointer: string; offset: number; version: string };
      let rest = "";
      for (let offset: number | undefined = args.offset; offset !== undefined; ) {
        const part = await runUserTool({ deps, user: null }, "read_text", { ...args, offset });
        if (!part.ok) throw new Error(part.error);
        const read = JSON.parse(part.text) as { text: string; more: boolean; next?: { offset: number } };
        rest += read.text;
        offset = read.more ? read.next?.offset : undefined;
      }
      expect(shown.slice(0, at) + rest).toBe(huge);
      const restAt = restGuidance.lastIndexOf("[[orch-cut");
      expect(restGuidance.slice(0, restAt)).toBe(huge.slice(0, restAt));
    } finally {
      db.$client.close();
    }
  });

  test("pages legacy guidance with a bounded page size and cursor", async () => {
    const db = createDb(":memory:");
    try {
      for (let i = 0; i < 21; i++) {
        db.insert(schema.modelGuidanceLegacy)
          .values({
            ownerKey: "",
            profileId: `p${String(i).padStart(2, "0")}`,
            guidance: `raw-${i}`,
            createdAt: i + 1,
            updatedAt: i + 1,
          })
          .run();
      }
      const deps = createDeps(parseServerConfig({ dataDir: "/nonexistent" }, "/"), {
        db,
        webDist: "/nonexistent/dist",
        builtinThemesDir: "/nonexistent/themes",
      });
      const app = createApp(deps);
      const first = await app.request("/api/model-guidance/legacy");
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { items: { profileId: string }[]; more: boolean; next?: { after: string } };
      expect(firstBody.items).toHaveLength(20);
      expect(firstBody.more).toBe(true);
      expect(firstBody.next).toEqual({ after: "p19" });
      const second = await app.request("/api/model-guidance/legacy?after=p19");
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({
        items: [{ profileId: "p20", guidance: "raw-20", createdAt: 21, updatedAt: 21 }],
        more: false,
      });
    } finally {
      db.$client.close();
    }
  });

  test("consolidates per owner, keeps owners and ownerless auth apart, strips profiles, and keeps task snapshots", () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-guidance-migrate-"));
    try {
      const path = join(dir, "orch.sqlite");
      const old = oldDb(dir, path, 15);
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      const insertProfile = old.query(
        "INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      insertProfile.run(
        "a1",
        "alice",
        JSON.stringify({ ...base, modelGuidance: [{ model: "p/a", speed: "fast" }, { model: "p/b", capability: "strong" }] }),
        1,
        1,
        1,
      );
      insertProfile.run(
        "a2",
        "alice",
        JSON.stringify({
          ...base,
          name: "P2",
          modelGuidance: [
            { model: "p/a", speed: "slow", capability: "ok" },
            { model: "p/c", bestUse: "tests" },
          ],
        }),
        0,
        2,
        2,
      );
      insertProfile.run("b1", "bob", JSON.stringify({ ...base, modelGuidance: [{ model: "p/a", speed: "bob-fast" }] }), 1, 3, 3);
      insertProfile.run("n1", null, JSON.stringify({ ...base, modelGuidance: [{ model: "p/n", speed: "local" }] }), 1, 4, 4);
      insertProfile.run("n2", null, JSON.stringify({ ...base, name: "P2", modelGuidance: [{ model: "p/n", capability: "none" }] }), 0, 5, 5);
      const legacySettings = {
        repos: [{ github: "acme/app" }],
        managerModels: { model: "p/m" },
        modelPolicy: { implementation: null, review: null, light: null, pool: null, modelGuidance: [{ model: "p/old", speed: "kept" }] },
      };
      old
        .query("INSERT INTO tasks (id, title, status, settings, integration, created_at, updated_at) VALUES ('t', 'Old task', 'active', ?, '{}', 1, 1)")
        .run(JSON.stringify(legacySettings));
      old.close();

      const db = createDb(path);
      try {
        const rows = db.select().from(schema.modelGuidance).all().sort((a, b) => a.ownerKey.localeCompare(b.ownerKey));
        expect(rows.map((row) => row.ownerKey)).toEqual(["", "alice", "bob"]);
        const alice: ModelGuidance = [
          { model: "p/a", speed: "fast; slow", capability: "ok" },
          { model: "p/b", capability: "strong" },
          { model: "p/c", bestUse: "tests" },
        ];
        expect(getModelGuidance({ db }, "alice")).toEqual(alice);
        expect(getModelGuidance({ db }, "bob")).toEqual([{ model: "p/a", speed: "bob-fast" }]);
        expect(getModelGuidance({ db }, null)).toEqual([{ model: "p/n", speed: "local", capability: "none" }]);
        expect(Object.fromEntries(rows.map((row) => [row.ownerKey, row.guidance]))).toEqual({
          "": [{ model: "p/n", speed: "local", capability: "none" }],
          alice,
          bob: [{ model: "p/a", speed: "bob-fast" }],
        });
        for (const stored of db.select().from(schema.modelProfiles).all()) {
          expect(stored.profile).not.toHaveProperty("modelGuidance");
        }
        expect(listModelProfiles({ db }, "alice").map((profile) => profile.name)).toEqual(["P", "P2"]);
        expect(listModelProfiles({ db }, "alice").every((profile) => !("modelGuidance" in profile))).toBe(true);
        expect(listModelProfiles({ db }, null).map((profile) => profile.name)).toEqual(["P", "P2"]);
        expect(getLegacyModelGuidance({ db }, "alice").map((row) => row.profileId)).toEqual(["a1", "a2"]);
        expect(getLegacyModelGuidance({ db }, "bob").map((row) => row.profileId)).toEqual(["b1"]);
        expect(getLegacyModelGuidance({ db }, null).map((row) => row.profileId)).toEqual(["n1", "n2"]);

        const storedTask = db.select().from(schema.tasks).get()!;
        expect(taskRow(storedTask).settings.modelPolicy?.modelGuidance).toEqual([{ model: "p/old", speed: "kept" }]);
        // Running the consolidation again changes nothing.
        migrateModelGuidance(db);
        expect(getModelGuidance({ db }, "alice")).toEqual(alice);
      } finally {
        db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves more than the write limit across profiles and skips invalid legacy entries explicitly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-guidance-overflow-"));
    try {
      const path = join(dir, "orch.sqlite");
      const old = oldDb(dir, path, 15);
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      const insertProfile = old.query(
        "INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const first = Array.from({ length: 30 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" }));
      const second = [
        ...Array.from({ length: 25 }, (_, i) => ({ model: `p/m${29 + i}`, speed: i === 0 ? "slow" : "fast" })),
        { model: "", speed: "invalid" },
        { model: "p/blank", speed: " " },
      ];
      insertProfile.run("a1", null, JSON.stringify({ ...base, modelGuidance: first }), 1, 1, 1);
      insertProfile.run("a2", null, JSON.stringify({ ...base, name: "P2", modelGuidance: second }), 0, 2, 2);
      insertProfile.run("b1", "bob", JSON.stringify({ ...base, modelGuidance: [{ model: "p/bob", speed: "fast" }] }), 1, 3, 3);
      old.close();

      const db = createDb(path);
      try {
        const migrated = getModelGuidance({ db }, null);
        expect(migrated).toHaveLength(54);
        expect(migrated[0]).toEqual({ model: "p/m0", speed: "fast" });
        expect(migrated[29]).toEqual({ model: "p/m29", speed: "fast; slow" });
        expect(migrated[53]).toEqual({ model: "p/m53", speed: "fast" });
        expect(migrated.some((entry) => entry.model === "" || entry.model === "p/blank")).toBe(false);
        expect(getModelGuidance({ db }, "bob")).toEqual([{ model: "p/bob", speed: "fast" }]);
        const legacyOwnerless = getLegacyModelGuidance({ db }, null);
        expect(legacyOwnerless.map((row) => row.profileId)).toEqual(["a1", "a2"]);
        expect(legacyOwnerless[1]!.guidance).toEqual(second);
        expect(db.select().from(schema.modelProfiles).all().every((row) => !("modelGuidance" in row.profile))).toBe(true);
        // The migrated row is stable when migration runs again, and new profile writes do not carry guidance.
        migrateModelGuidance(db);
        expect(getModelGuidance({ db }, null)).toHaveLength(54);

        // Migrated guidance beyond the write limit must not block task creation or model switches.
        const deps = createDeps(parseServerConfig({ dataDir: "/nonexistent" }, "/"), {
          db,
          webDist: "/nonexistent/dist",
          builtinThemesDir: "/nonexistent/themes",
        });
        const app = createApp(deps);
        const profiles = listModelProfiles({ db }, null);
        expect(profiles).toHaveLength(2);
        const createRes = await app.request("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Migrated guidance task",
            message: "go",
            settings: {
              repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
              ...taskModelsOf(profiles[0]!, migrated),
            },
          }),
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as { id: string; settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
        expect(created.settings.modelPolicy?.modelGuidance).toEqual(migrated);
        const switchRes = await app.request(`/api/tasks/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: taskModelsOf(profiles[1]!, migrated) }),
        });
        expect(switchRes.status).toBe(200);
        const switched = (await switchRes.json()) as { settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
        expect(switched.settings.modelPolicy?.modelGuidance).toEqual(migrated);

        const malformedUnrelated = Array.from({ length: MODEL_GUIDANCE_MAX + 1 }, () => ({
          model: "",
          speed: "bad\nline",
        }));
        const createMalformedUnrelated = await app.request("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Malformed unrelated guidance",
            message: "go",
            settings: {
              repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
              ...taskModelsOf(profiles[0]!, malformedUnrelated),
            },
          }),
        });
        expect(createMalformedUnrelated.status).toBe(400);
        const createMalformedBody = (await createMalformedUnrelated.json()) as { errors: string[] };
        expect(createMalformedBody.errors[0]).toContain("at most 50 entries");
        const switchMalformedUnrelated = await app.request(`/api/tasks/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: taskModelsOf(profiles[1]!, malformedUnrelated) }),
        });
        expect(switchMalformedUnrelated.status).toBe(400);
        const switchMalformedBody = (await switchMalformedUnrelated.json()) as { errors: string[] };
        expect(switchMalformedBody.errors[0]).toContain("at most 50 entries");
        const unrelated = Array.from({ length: MODEL_GUIDANCE_MAX + 1 }, (_, i) => ({
          model: `p/unrelated${i}`,
          speed: "fast",
        }));
        const createUnrelated = await app.request("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Unrelated guidance",
            message: "go",
            settings: {
              repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
              ...taskModelsOf(profiles[0]!, unrelated),
            },
          }),
        });
        expect(createUnrelated.status).toBe(400);
        const createUnrelatedBody = (await createUnrelated.json()) as { errors: string[] };
        expect(createUnrelatedBody.errors[0]).toContain("at most 50 entries");
        const switchUnrelated = await app.request(`/api/tasks/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: taskModelsOf(profiles[1]!, unrelated) }),
        });
        expect(switchUnrelated.status).toBe(400);

        // A task's existing snapshot above 50 entries stays accepted when settings keep the same profile/rules.
        setModelGuidance({ db }, null, [{ model: "p/current", speed: "fast" }]);
        const keepSettings = await app.request(`/api/tasks/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            settings: {
              repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
              ...taskModelsOf(profiles[1]!, migrated),
            },
          }),
        });
        expect(keepSettings.status).toBe(200);
        const kept = (await keepSettings.json()) as { settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
        expect(kept.settings.modelPolicy?.modelGuidance).toEqual(migrated);

        const oversized = Array.from({ length: OVERSIZED_GUIDANCE_COUNT + 1 }, (_, i) => ({
          model: `p/m${i}`,
          speed: "fast",
        }));
        const createTooMany = await app.request("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Too much guidance",
            message: "go",
            settings: {
              repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
              ...taskModelsOf(profiles[0]!, oversized),
            },
          }),
        });
        expect(createTooMany.status).toBe(400);
        const switchTooMany = await app.request(`/api/tasks/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: taskModelsOf(profiles[1]!, oversized) }),
        });
        expect(switchTooMany.status).toBe(400);
      } finally {
        db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("profile-shaped task policies take the owner's current guidance, ignoring stale or omitted copies", async () => {
    const deps = testDeps();
    const app = createApp(deps);
    const profile = createModelProfile(deps, null, {
      name: "Daily",
      managerModel: "p/m",
      implementation: null,
      review: null,
      light: null,
      pool: null,
    });
    const oldGuidance = [{ model: "p/old", speed: "fast" }];
    const currentGuidance = [{ model: "p/current", capability: "strong" }];
    setModelGuidance(deps, null, currentGuidance);
    const stale = taskModelsOf(profile, oldGuidance);
    const repos = [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }];
    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Stale", message: "go", settings: { repos, ...stale } }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { id: string; settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
    expect(createdBody.settings.modelPolicy?.modelGuidance).toEqual(currentGuidance);

    const bare = {
      managerModels: stale.managerModels,
      modelPolicy: { profile: stale.modelPolicy.profile!, implementation: null, review: null, light: null, pool: null },
    };
    const switched = await app.request(`/api/tasks/${createdBody.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: bare }),
    });
    expect(switched.status).toBe(200);
    const switchedBody = (await switched.json()) as { settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
    expect(switchedBody.settings.modelPolicy?.modelGuidance).toEqual(currentGuidance);

    const laterGuidance = [{ model: "p/later", bestUse: "tests" }];
    setModelGuidance(deps, null, laterGuidance);
    const renamed = await app.request(`/api/tasks/${createdBody.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Renamed" }),
    });
    expect(renamed.status).toBe(200);
    const renamedBody = (await renamed.json()) as { settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
    expect(renamedBody.settings.modelPolicy?.modelGuidance).toEqual(currentGuidance);

    const restale = await app.request(`/api/tasks/${createdBody.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: stale }),
    });
    expect(restale.status).toBe(200);
    const restaleBody = (await restale.json()) as { settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
    expect(restaleBody.settings.modelPolicy?.modelGuidance).toEqual(laterGuidance);

    const other = createModelProfile(deps, null, {
      name: "Other",
      managerModel: "p/other",
      implementation: null,
      review: null,
      light: null,
      pool: null,
    });
    const replaced = await app.request(`/api/tasks/${createdBody.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { repos, ...taskModelsOf(other, oldGuidance) } }),
    });
    expect(replaced.status).toBe(200);
    const replacedBody = (await replaced.json()) as {
      settings: { modelPolicy?: { profile?: ModelPolicy["profile"]; modelGuidance?: ModelGuidance } };
    };
    expect(replacedBody.settings.modelPolicy?.modelGuidance).toEqual(laterGuidance);

    const managerGuidance = [{ model: "p/manager", speed: "slow" }];
    setModelGuidance(deps, null, managerGuidance);
    const changedManager = {
      repos,
      managerModels: { model: "p/m2" },
      modelPolicy: {
        profile: replacedBody.settings.modelPolicy!.profile!,
        implementation: null,
        review: null,
        light: null,
        pool: null,
        modelGuidance: oldGuidance,
      },
    };
    const managerChanged = await app.request(`/api/tasks/${createdBody.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: changedManager }),
    });
    expect(managerChanged.status).toBe(200);
    const managerChangedBody = (await managerChanged.json()) as {
      settings: { modelPolicy?: { modelGuidance?: ModelGuidance } };
    };
    expect(managerChangedBody.settings.modelPolicy?.modelGuidance).toEqual(managerGuidance);

    const newerGuidance = [{ model: "p/newer", bestUse: "review" }];
    setModelGuidance(deps, null, newerGuidance);
    const sameModels = await app.request(`/api/tasks/${createdBody.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: changedManager }),
    });
    expect(sameModels.status).toBe(200);
    const sameModelsBody = (await sameModels.json()) as {
      settings: { modelPolicy?: { modelGuidance?: ModelGuidance } };
    };
    expect(sameModelsBody.settings.modelPolicy?.modelGuidance).toEqual(managerGuidance);
  });

  test("keeps migrated guidance above the request snapshot cap usable for task creation and model switching", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-guidance-large-"));
    try {
      const path = join(dir, "orch.sqlite");
      const old = oldDb(dir, path, 15);
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      const insertProfile = old.query(
        "INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const entries = Array.from({ length: OVERSIZED_GUIDANCE_COUNT + 50 }, (_, i) => ({
        model: `p/m${i}`,
        speed: "fast",
      }));
      for (let i = 0; i < 11; i++) {
        const chunk = entries.slice(i * 50, (i + 1) * 50);
        insertProfile.run(
          `p${i}`,
          null,
          JSON.stringify({ ...base, name: `P${i}`, modelGuidance: chunk }),
          i === 0 ? 1 : 0,
          i + 1,
          i + 1,
        );
      }
      old.close();

      const db = createDb(path);
      try {
        const migrated = getModelGuidance({ db }, null);
        expect(migrated).toHaveLength(OVERSIZED_GUIDANCE_COUNT + 50);
        const deps = createDeps(parseServerConfig({ dataDir: "/nonexistent" }, "/"), {
          db,
          webDist: "/nonexistent/dist",
          builtinThemesDir: "/nonexistent/themes",
        });
        const app = createApp(deps);
        const profiles = listModelProfiles({ db }, null);
        expect(profiles).toHaveLength(11);
        const createRes = await app.request("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Migrated large guidance task",
            message: "go",
            settings: {
              repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
              ...taskModelsOf(profiles[0]!, migrated),
            },
          }),
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as { id: string; settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
        expect(created.settings.modelPolicy?.modelGuidance).toEqual(migrated);
        const switchRes = await app.request(`/api/tasks/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: taskModelsOf(profiles[1]!, migrated) }),
        });
        expect(switchRes.status).toBe(200);
        const switched = (await switchRes.json()) as { settings: { modelPolicy?: { modelGuidance?: ModelGuidance } } };
        expect(switched.settings.modelPolicy?.modelGuidance).toEqual(migrated);

        const different = migrated.map((entry, i) => ({ ...entry, speed: i === 0 ? "slow" : "fast" }));
        const createDifferent = await app.request("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Different guidance of the same length",
            message: "go",
            settings: {
              repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
              ...taskModelsOf(profiles[0]!, different),
            },
          }),
        });
        expect(createDifferent.status).toBe(400);
        const createDifferentBody = (await createDifferent.json()) as { errors: string[] };
        expect(createDifferentBody.errors[0]).toContain("at most 50 entries");
        const switchDifferent = await app.request(`/api/tasks/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: taskModelsOf(profiles[1]!, different) }),
        });
        expect(switchDifferent.status).toBe(400);
        const putOverLimit = await app.request("/api/model-guidance", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(Array.from({ length: MODEL_GUIDANCE_MAX + 1 }, (_, i) => ({ model: `p/put${i}`, speed: "fast" }))),
        });
        expect(putOverLimit.status).toBe(400);
        expect(getModelGuidance({ db }, null)).toEqual(migrated);
      } finally {
        db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bounds get_model_guidance of a large migrated list and recovers its exact JSON through read_text", async () => {
    const db = createDb(":memory:");
    try {
      const base = { name: "P", managerModel: "p/m", implementation: null, review: null, light: null, pool: null };
      const entries = Array.from({ length: 800 }, (_, i) => ({
        model: `p/m${i}-${"x".repeat(60)}`,
        speed: "fast",
      }));
      db.$client
        .query("INSERT INTO model_profiles (id, user_id, profile, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("g1", null, JSON.stringify({ ...base, modelGuidance: entries }), 1, 1, 1);
      migrateModelGuidance(db);
      const migrated = getModelGuidance({ db }, null);
      expect(migrated).toEqual(entries);
      expect(migrated.length).toBeGreaterThan(MODEL_GUIDANCE_MAX);

      const deps = createDeps(parseServerConfig({ dataDir: "/nonexistent" }, "/"), {
        db,
        webDist: "/nonexistent/dist",
        builtinThemesDir: "/nonexistent/themes",
      });
      const app = createApp(deps);
      const getRes = await app.request("/api/model-guidance");
      expect(getRes.status).toBe(200);
      const fetched: unknown = await getRes.json();
      expect(ModelGuidanceList.safeParse(fetched).success).toBe(true);
      expect(ModelGuidance.safeParse(fetched).success).toBe(false);
      const putRes = await app.request("/api/model-guidance", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(migrated),
      });
      expect(putRes.status).toBe(400);

      const out = await runUserTool({ deps, user: null }, "get_model_guidance", {});
      expect(out.ok).toBe(true);
      if (!out.ok) throw new Error(out.error);
      expect(out.text.length).toBeLessThanOrEqual(RESULT_MAX);
      expect(out.text).toContain(CUT_MARK);
      const shown = JSON.parse(out.text) as { guidance: unknown[] };
      const last = shown.guidance.at(-1);
      expect(typeof last).toBe("string");
      const markerText = last as string;
      const at = markerText.indexOf(CUT_MARK);
      expect(at).toBeGreaterThan(-1);
      const marker = /read_text (\{.*\})\]\]$/s.exec(markerText.slice(at));
      if (!marker) throw new Error(`unreadable marker: ${markerText.slice(at)}`);
      const args = JSON.parse(marker[1]!) as { source: string; pointer: string; offset: number; version: string };
      expect(args.source).toBe("model-guidance");
      expect(args.pointer).toBe("/guidance");
      let rest = "";
      for (let offset: number | undefined = args.offset; offset !== undefined; ) {
        const part = await runUserTool({ deps, user: null }, "read_text", { ...args, offset });
        expect(part.ok).toBe(true);
        if (!part.ok) throw new Error(part.error);
        const read = JSON.parse(part.text) as { text: string; more: boolean; next?: { offset: number } };
        rest += read.text;
        offset = read.more ? read.next?.offset : undefined;
      }
      const recovered = [
        ...(shown.guidance.slice(0, -1) as typeof migrated),
        ...(JSON.parse(`[${rest}`) as typeof migrated),
      ];
      expect(recovered).toEqual(migrated);
    } finally {
      db.$client.close();
    }
  });
});
