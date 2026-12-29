import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, schema } from "../src/db";
import { taskRow } from "../src/rows";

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

test("a task stored before copies (0011) has none after the migration", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-migrate-"));
  try {
    const path = join(dir, "orch.sqlite");
    const old = oldDb(dir, path, 11);
    const settings = { repos: [{ github: "acme/app", localPath: "/src/app" }], managerModels: { model: "m" } };
    old
      .query("INSERT INTO tasks (id, title, status, settings, integration, created_at, updated_at) VALUES ('t', 'Old', 'active', ?, '{}', 1, 1)")
      .run(JSON.stringify(settings));
    old.close();
    const db = createDb(path);
    const stored = db.select().from(schema.tasks).get()!;
    expect(taskRow(stored)).toMatchObject({ id: "t", settings, copies: {} });
    expect(stored.pendingModelSwitches).toEqual([]);
    db.$client.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
