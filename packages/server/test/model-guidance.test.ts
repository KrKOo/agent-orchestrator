import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";
import { SESSION_COOKIE, signSession, upsertUser, type SessionUser } from "../src/auth/session";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { getModelGuidance, legacyGuidanceSource, setModelGuidance } from "../src/model-guidance-ops";
import { runUserTool } from "../src/user-tools";
import { versionOf } from "../src/user-tools/bounded";
import { testDeps } from "./helpers";

const SECRET = "s".repeat(40);
const ALICE = { id: "1001", login: "alice" };
const BOB = { id: "2002", login: "bob" };

function githubDeps(): AppDeps {
  const deps = testDeps({
    config: {
      publicUrl: "https://orch.example.com",
      auth: { mode: "github", allowedLogins: ["alice", "bob"], sessionSecret: SECRET },
      github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "cid", clientSecret: "cs", webhookSecret: "wh" },
    },
    credentials: { configured: false, tokenFor: async () => "x" },
  });
  for (const user of [ALICE, BOB]) upsertUser(deps, user);
  return deps;
}

function client(deps: AppDeps, user: SessionUser | null) {
  const app = createApp(deps);
  const call = async (method: string, body?: unknown) => {
    const res = await app.request("/api/model-guidance", {
      method,
      headers: { ...(user ? { Cookie: `${SESSION_COOKIE}=${signSession(SECRET, user)}` } : {}), "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const raw = async (method: string, body: string) => {
    const res = await app.request("/api/model-guidance", {
      method,
      headers: { ...(user ? { Cookie: `${SESSION_COOKIE}=${signSession(SECRET, user)}` } : {}), "Content-Type": "application/json" },
      body,
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };
  return { call, raw };
}

describe("/api/model-guidance", () => {
  test("reads an empty list and replaces it as a whole, trimming notes and omitting blank fields", async () => {
    const { call } = client(testDeps(), null);
    expect(await call("GET")).toEqual({ status: 200, json: [] });
    const saved = await call("PUT", [
      { model: " p/a ", speed: " fast ", capability: " ", bestUse: " light edits " },
      { model: "p/b", capability: "strong" },
    ]);
    expect(saved).toEqual({
      status: 200,
      json: [
        { model: "p/a", speed: "fast", bestUse: "light edits" },
        { model: "p/b", capability: "strong" },
      ],
    });
    expect((await call("GET")).json).toEqual(saved.json);
    const replaced = [{ model: "p/c", speed: "slow" }];
    expect((await call("PUT", replaced)).json).toEqual(replaced);
    expect((await call("GET")).json).toEqual(replaced);
    expect((await call("PUT", [])).json).toEqual([]);
    expect((await call("GET")).json).toEqual([]);
  });

  test("invalid lists are a 400 and store nothing", async () => {
    const { call, raw } = client(testDeps(), null);
    const valid = [{ model: "p/a", speed: "fast" }];
    expect((await call("PUT", valid)).status).toBe(200);
    expect((await raw("PUT", "{broken")).status).toBe(400);
    for (const body of [
      { guidance: valid },
      [{ model: "", speed: "fast" }],
      [{ model: "p/a" }],
      [{ model: "p/a", speed: " " }],
      [{ model: "p/a", speed: "line\nbreak" }],
      [{ model: "p/a\n- fake line", speed: "fast" }],
      [{ model: "p/a", speed: "x".repeat(121) }],
      [
        { model: "p/a", speed: "fast" },
        { model: " p/a ", capability: "strong" },
      ],
      Array.from({ length: 51 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" })),
    ]) {
      const res = await call("PUT", body);
      expect(res.status).toBe(400);
      expect(res.json.errors.length).toBeGreaterThan(0);
    }
    expect((await call("GET")).json).toEqual(valid);
  });

  test("users keep independent guidance and auth mode none has its own ownerless list", async () => {
    const deps = githubDeps();
    const alice = client(deps, ALICE);
    const bob = client(deps, BOB);
    expect((await alice.call("GET")).json).toEqual([]);
    expect((await bob.call("GET")).json).toEqual([]);
    expect((await alice.call("PUT", [{ model: "p/a", speed: "alice" }])).json).toEqual([{ model: "p/a", speed: "alice" }]);
    expect((await bob.call("PUT", [{ model: "p/a", speed: "bob" }])).json).toEqual([{ model: "p/a", speed: "bob" }]);
    expect((await alice.call("GET")).json).toEqual([{ model: "p/a", speed: "alice" }]);
    expect((await bob.call("GET")).json).toEqual([{ model: "p/a", speed: "bob" }]);
    // The ownerless row is separate from every GitHub user, even in the same database.
    setModelGuidance(deps, null, [{ model: "p/ownerless", bestUse: "no login" }]);
    expect(getModelGuidance(deps, null)).toEqual([{ model: "p/ownerless", bestUse: "no login" }]);
    expect(getModelGuidance(deps, ALICE.id)).toEqual([{ model: "p/a", speed: "alice" }]);
    expect(getModelGuidance(deps, BOB.id)).toEqual([{ model: "p/a", speed: "bob" }]);
    expect((await alice.call("GET")).json).toEqual([{ model: "p/a", speed: "alice" }]);
    expect((await client(deps, null).call("GET")).status).toBe(401);

    // Auth mode none reads and replaces the ownerless list through the sessionless API.
    const ownerlessDeps = testDeps();
    const ownerless = client(ownerlessDeps, null);
    expect((await ownerless.call("PUT", [{ model: "p/ownerless", bestUse: "no login" }])).json).toEqual([
      { model: "p/ownerless", bestUse: "no login" },
    ]);
    expect((await ownerless.call("GET")).json).toEqual([{ model: "p/ownerless", bestUse: "no login" }]);
    expect(getModelGuidance(ownerlessDeps, null)).toEqual([{ model: "p/ownerless", bestUse: "no login" }]);
  });

  test("keeps raw legacy guidance isolated per user in REST, tools and read_text", async () => {
    const deps = githubDeps();
    const aliceGuidance = [{ model: "p/a", speed: "alice" }];
    const bobGuidance = [{ model: "p/b", speed: "bob" }];
    deps.db
      .insert(schema.modelGuidanceLegacy)
      .values([
        { ownerKey: ALICE.id, profileId: "a1", guidance: aliceGuidance, createdAt: 1, updatedAt: 1 },
        { ownerKey: BOB.id, profileId: "b1", guidance: bobGuidance, createdAt: 2, updatedAt: 2 },
        { ownerKey: "", profileId: "n1", guidance: [{ model: "p/n", speed: "none" }], createdAt: 3, updatedAt: 3 },
      ])
      .run();
    const app = createApp(deps);
    const legacy = (user: SessionUser, query = "") =>
      app.request(`/api/model-guidance/legacy${query}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${signSession(SECRET, user)}` },
      });

    const aliceRes = await legacy(ALICE);
    expect(aliceRes.status).toBe(200);
    const alicePage = (await aliceRes.json()) as { items: { profileId: string; guidance: unknown }[] };
    expect(alicePage.items.map((row) => row.profileId)).toEqual(["a1"]);
    expect(JSON.stringify(alicePage)).not.toContain("bob");
    expect(JSON.stringify(alicePage)).not.toContain("p/n");
    const bobRes = await legacy(BOB);
    expect(bobRes.status).toBe(200);
    const bobPage = (await bobRes.json()) as { items: { profileId: string; guidance: unknown }[] };
    expect(bobPage.items.map((row) => row.profileId)).toEqual(["b1"]);
    expect(JSON.stringify(bobPage)).not.toContain("alice");
    expect(JSON.stringify(bobPage)).not.toContain("p/n");
    // Another owner's known profile id is not a valid cursor.
    expect((await legacy(BOB, "?after=a1")).status).toBe(400);

    const aliceList = await runUserTool({ deps, user: ALICE }, "list_legacy_model_guidance", {});
    expect(aliceList.ok).toBe(true);
    if (!aliceList.ok) throw new Error(aliceList.error);
    expect(JSON.parse(aliceList.text)).toEqual({
      legacy: [{ profileId: "a1", guidance: aliceGuidance, createdAt: 1, updatedAt: 1 }],
      more: false,
    });
    const bobList = await runUserTool({ deps, user: BOB }, "list_legacy_model_guidance", {});
    expect(bobList.ok).toBe(true);
    if (!bobList.ok) throw new Error(bobList.error);
    expect(JSON.parse(bobList.text).legacy.map((row: { profileId: string }) => row.profileId)).toEqual(["b1"]);
    expect(await runUserTool({ deps, user: BOB }, "list_legacy_model_guidance", { after: "a1" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("no such legacy"),
    });

    const args = {
      source: legacyGuidanceSource("a1"),
      pointer: "/guidance",
      offset: 0,
      version: versionOf(JSON.stringify(aliceGuidance)),
    };
    const own = await runUserTool({ deps, user: ALICE }, "read_text", args);
    expect(own.ok).toBe(true);
    if (own.ok) expect(JSON.parse(own.text).text).toBe(JSON.stringify(aliceGuidance));
    expect(await runUserTool({ deps, user: BOB }, "read_text", args)).toMatchObject({
      ok: false,
      error: expect.stringContaining("no such value"),
    });
  });
});
