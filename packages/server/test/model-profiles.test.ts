import { describe, expect, test } from "bun:test";
import type { ModelProfileBody, ModelProfileRow } from "@orch/protocol";
import { createApp } from "../src/app";
import { PASSWORD_USER_ID, SESSION_COOKIE, signSession, upsertUser, type SessionUser } from "../src/auth/session";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { testDeps } from "./helpers";

const SECRET = "s".repeat(40);
const ALICE = { id: "1001", login: "alice" };
const BOB = { id: "2002", login: "bob" };
const profile = (name: string, over: Partial<ModelProfileBody> = {}): ModelProfileBody => ({
  name,
  managerModel: "p/m",
  implementation: "p/impl",
  review: null,
  light: null,
  pool: ["p/a"],
  ...over,
});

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
  const call = async (method: string, path = "", body?: unknown) => {
    const res = await app.request(`/api/model-profiles${path}`, {
      method,
      headers: { ...(user ? { Cookie: `${SESSION_COOKIE}=${signSession(SECRET, user)}` } : {}), "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const create = async (name: string): Promise<ModelProfileRow> => (await call("POST", "", profile(name))).json;
  /** `name*` is the default. */
  const names = async () => ((await call("GET")).json as ModelProfileRow[]).map((p) => p.name + (p.isDefault ? "*" : ""));
  return { call, create, names };
}

describe("/api/model-profiles", () => {
  test("creates, replaces and lists profiles in auth mode none", async () => {
    const { call, create, names } = client(testDeps(), null);
    expect((await call("GET")).json).toEqual([]);
    const res = await call("POST", "", profile(" Daily "));
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ ...profile("Daily"), id: expect.any(String), isDefault: true, createdAt: expect.any(Number), updatedAt: expect.any(Number) });
    await create("Other");
    const changed = profile("Changed", { implementation: null, pool: null });
    expect((await call("PUT", `/${res.json.id}`, changed)).json).toMatchObject({ ...changed, isDefault: true });
    expect(await names()).toEqual(["Changed*", "Other"]);
  });

  test("invalid bodies are a 400 and store nothing", async () => {
    const { call, names } = client(testDeps(), null);
    for (const body of [{}, profile(" "), profile("x", { managerModel: "" }), profile("x", { pool: [] }), { ...profile("x"), light: undefined }]) {
      const res = await call("POST", "", body);
      expect([res.status, res.json.errors.length > 0]).toEqual([400, true]);
    }
    expect(await names()).toEqual([]);
  });

  test("role pools round-trip, validate on their fields, and profiles reject per-profile guidance", async () => {
    const { call, names } = client(testDeps(), null);
    const legacy = await call("POST", "", profile("Legacy"));
    expect(legacy.status).toBe(201);
    expect(legacy.json).not.toHaveProperty("implementationPool");
    expect(legacy.json).not.toHaveProperty("modelGuidance");

    const full = {
      ...profile("Guided", { implementation: null, review: null, light: null }),
      implementationPool: ["p/i1", "p/i2"],
      reviewPool: null,
      lightPool: ["p/l1"],
    };
    const created = await call("POST", "", full);
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      ...full,
      implementationPool: ["p/i1", "p/i2"],
      reviewPool: null,
      lightPool: ["p/l1"],
    });
    expect((await call("PUT", `/${created.json.id}`, { ...full, reviewPool: ["p/r1"] })).json.reviewPool).toEqual(["p/r1"]);

    for (const [body, field] of [
      [{ ...full, implementationPool: [] }, "implementationPool"],
      [{ ...full, reviewPool: [] }, "reviewPool"],
      [{ ...full, lightPool: [] }, "lightPool"],
    ] as const) {
      const res = await call("POST", "", body);
      expect([res.status, res.json.errors.some((e: string) => e.startsWith(field))]).toEqual([400, true]);
    }
    for (const guidance of [[], [{ model: "p/i1", speed: "fast" }]]) {
      const body = { ...full, modelGuidance: guidance };
      expect((await call("POST", "", body)).status).toBe(400);
      expect((await call("PUT", `/${created.json.id}`, body)).status).toBe(400);
    }
    // An empty explicit group of a fixed purpose is harmless, as is an unused empty shared pool.
    expect((await call("POST", "", { ...full, implementation: "p/impl", implementationPool: [], pool: [] })).status).toBe(201);
    expect(await names()).toEqual(["Legacy*", "Guided", "Guided"]);
  });

  test("legacy profiles with stored per-profile guidance stay readable without exposing or storing it", async () => {
    const deps = testDeps();
    deps.db
      .insert(schema.modelProfiles)
      .values({
        id: "old",
        userId: null,
        profile: { ...profile("Old"), modelGuidance: [{ model: "p/a", speed: "fast" }] } as unknown as ModelProfileBody,
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const { call } = client(deps, null);
    const listed = await call("GET");
    expect(listed.status).toBe(200);
    expect(listed.json[0]).toMatchObject({ id: "old", name: "Old" });
    expect(listed.json[0]).not.toHaveProperty("modelGuidance");
    const rejected = await call("PUT", "/old", { ...profile("Changed"), modelGuidance: [{ model: "p/a", speed: "fast" }] });
    expect(rejected.status).toBe(400);
    const updated = await call("PUT", "/old", profile("Changed"));
    expect(updated.status).toBe(200);
    expect(updated.json).not.toHaveProperty("modelGuidance");
    expect(deps.db.select().from(schema.modelProfiles).get()!.profile).not.toHaveProperty("modelGuidance");
  });

  test("there is exactly one default while there are any", async () => {
    const { call, create, names } = client(testDeps(), null);
    const [a, b, c] = [await create("a"), await create("b"), await create("c")];
    expect(await names()).toEqual(["a*", "b", "c"]);
    expect((await call("POST", `/${c.id}/default`)).json).toMatchObject({ name: "c", isDefault: true });
    expect(await names()).toEqual(["a", "b", "c*"]);
    expect((await call("DELETE", `/${b.id}`)).status).toBe(204);
    expect(await names()).toEqual(["a", "c*"]);
    // The oldest one left takes over.
    await call("DELETE", `/${c.id}`);
    expect(await names()).toEqual(["a*"]);
    await call("DELETE", `/${a.id}`);
    await create("d");
    expect(await names()).toEqual(["d*"]);
  });

  test("users neither see nor change each other's profiles, and each has a default", async () => {
    const deps = githubDeps();
    const [alice, bob] = [client(deps, ALICE), client(deps, BOB)];
    const mine = await alice.create("mine");
    // One left by auth mode `none` belongs to nobody here.
    deps.db.insert(schema.modelProfiles).values({ id: "nobody", userId: null, profile: profile("nobody"), isDefault: true, createdAt: 1, updatedAt: 1 }).run();
    expect(await bob.names()).toEqual([]);
    for (const id of [mine.id, "nobody", "missing"]) {
      for (const [method, path, body] of [["PUT", `/${id}`, profile("stolen")], ["DELETE", `/${id}`], ["POST", `/${id}/default`]] as const) {
        expect(await bob.call(method, path, body)).toEqual({ status: 404, json: { error: "Model profile not found" } });
      }
    }
    const [one, two] = [await bob.create("one"), await bob.create("two")];
    await bob.call("POST", `/${two.id}/default`);
    await bob.call("DELETE", `/${two.id}`);
    expect(await bob.names()).toEqual(["one*"]);
    await bob.call("DELETE", `/${one.id}`);
    expect(await alice.names()).toEqual(["mine*"]);
    expect((await client(deps, null).call("GET")).status).toBe(401);
  });

  test("profiles survive a changed password username, unlike tokens", async () => {
    const deps = testDeps({ config: { auth: { mode: "password", username: "new", password: "correct horse battery", sessionSecret: SECRET } } });
    upsertUser(deps, { id: PASSWORD_USER_ID, login: "old" });
    deps.db.insert(schema.modelProfiles).values({ id: "p", userId: PASSWORD_USER_ID, profile: profile("kept"), isDefault: true, createdAt: 1, updatedAt: 1 }).run();
    const user = { id: PASSWORD_USER_ID, login: "new" };
    upsertUser(deps, user);
    expect(await client(deps, user).names()).toEqual(["kept*"]);
  });
});
