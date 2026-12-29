import { describe, expect, test } from "bun:test";
import type { ModelProfileRow } from "@orch/protocol";
import {
  EMPTY_PROFILE,
  guidanceHint,
  namedModels,
  poolHint,
  profileBody,
  profileDraft,
  profileSummary,
  purposePoolHint,
  selectedProfile,
  sharedPoolText,
  unavailableHint,
} from "../src/modelProfiles";

const row = (over: Partial<ModelProfileRow> = {}): ModelProfileRow => ({
  id: "1",
  name: "Daily",
  managerModel: "p/m",
  implementation: "p/impl",
  review: null,
  light: "p/m",
  pool: ["p/a", "p/b"],
  isDefault: false,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const ALL_FIXED = { review: "p/review" };

test("the default is selected until another existing profile is picked", () => {
  const profiles = [row(), row({ id: "2", isDefault: true })];
  expect(selectedProfile(profiles, null)?.id).toBe("2");
  expect(selectedProfile(profiles, "1")?.id).toBe("1");
  expect(selectedProfile(profiles, "deleted")?.id).toBe("2");
  expect(selectedProfile([], "1")).toBeUndefined();
});

test("the summary names purposes in plain words, and the pool only when it matters", () => {
  expect(profileSummary(row())).toBe("Manager: p/m · Implementation: p/impl · Review: manager picks · Light subtasks: p/m · picks from 4 models");
  expect(profileSummary(row(ALL_FIXED))).not.toContain("picks");
  expect(profileSummary(row({ implementation: "p/a", light: "p/a", pool: ["p/a"] }))).toContain("picks from 1 model");
  expect(profileSummary(row({ pool: null }))).toContain("picks from any model");
});

test("the hint lists models no online runner offers", () => {
  const named = namedModels({ model: "p/m" }, row());
  expect(named).toEqual(["p/m", "p/impl", "p/a", "p/b"]);
  const offer = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
  expect(unavailableHint(named, offer(...named))).toBeNull();
  expect(unavailableHint(named, offer("p/m", "p/a", "p/b"))).toContain("offers p/impl right now");
  expect(unavailableHint(named, [])).toContain("cannot be checked");
  expect(unavailableHint([], [])).toBeNull();
});

describe("profileBody", () => {
  test("is null while something is missing", () => {
    expect(profileBody(EMPTY_PROFILE)).toBeNull();
    expect(profileBody(profileDraft(row({ managerModel: " " })))).toBeNull();
    expect(profileBody(profileDraft(row({ pool: [] })))).toBeNull();
  });

  test("saves an id typed but not added yet, and says what an empty pool needs", () => {
    const draft = profileDraft(row({ pool: ["p/a"] }));
    expect(profileBody(draft, " q/new ")?.pool).toEqual(["p/a", "q/new"]);
    expect(profileBody(draft, "p/a")?.pool).toEqual(["p/a"]);
    expect(profileBody({ ...draft, pool: null }, "q/new")?.pool).toBeNull();
    const empty = { ...draft, pool: [] };
    expect(poolHint(empty)).toContain("Pick at least one model");
    expect(poolHint(empty, "q/new")).toBeNull();
    expect(profileBody(empty, "q/new")?.pool).toEqual(["q/new"]);
    for (const fine of [draft, { ...draft, pool: null }, { ...empty, review: "p/review" }]) expect(poolHint(fine)).toBeNull();
  });

  test("drops a pool that is not shown, and copies get a name that fits", () => {
    expect(profileBody(profileDraft(row({ ...ALL_FIXED, pool: [] })))).toMatchObject({ pool: null, review: "p/review" });
    const copy = profileBody(profileDraft(row({ name: "x".repeat(100) }), true))!;
    expect(copy.name).toEndWith("x (copy)");
    expect(copy.name.length).toBeLessThanOrEqual(100);
    expect(copy).not.toHaveProperty("id");
  });
});

test("role groups show per purpose and guidance models are named for availability checks", () => {
  const custom = row({
    implementation: null,
    implementationPool: ["p/i1", "p/i2"],
    review: null,
    reviewPool: null,
    light: "p/m",
    pool: ["p/shared"],
    modelGuidance: [{ model: "p/i1", speed: "fast" }],
  });
  expect(profileSummary(custom)).toBe(
    "Manager: p/m · Implementation: manager picks from p/i1, p/i2 · Review: manager picks (any model) · Light subtasks: p/m",
  );
  expect(namedModels({ model: "p/m" }, custom)).toEqual(["p/m", "p/i1", "p/i2"]);
  expect(sharedPoolText(custom)).toBeNull();
  expect(sharedPoolText(row())).toBe("p/a, p/b, p/impl, p/m");

  const ignored = row({
    implementation: "p/impl",
    implementationPool: ["p/ignored"],
    review: "p/review",
    light: "p/light",
    pool: ["p/shared"],
    modelGuidance: [{ model: "p/g", capability: "strong" }],
  });
  expect(namedModels({ model: "p/m" }, ignored)).toEqual(["p/m", "p/impl", "p/review", "p/light", "p/g"]);
  expect(profileSummary(ignored)).not.toContain("picks");
});

test("profileDraft preserves and deep-copies new fields, and legacy rows stay without them", () => {
  const guided = row({
    implementationPool: ["p/i1"],
    reviewPool: null,
    lightPool: ["p/l1"],
    modelGuidance: [{ model: "p/i1", speed: "fast" }],
  });
  const draft = profileDraft(guided, true);
  expect(draft).toMatchObject({
    implementationPool: ["p/i1"],
    reviewPool: null,
    lightPool: ["p/l1"],
    modelGuidance: [{ model: "p/i1", speed: "fast" }],
  });
  expect(draft.name).toEndWith(" (copy)");
  draft.modelGuidance![0]!.speed = "slow";
  expect(guided.modelGuidance![0]!.speed).toBe("fast");
  const legacy = profileDraft(row());
  expect(legacy).not.toHaveProperty("implementationPool");
  expect(legacy).not.toHaveProperty("reviewPool");
  expect(legacy).not.toHaveProperty("lightPool");
  expect(legacy).not.toHaveProperty("modelGuidance");
});

test("profileBody keeps role groups as chosen, trims guidance, and omits unused fields", () => {
  const legacy = profileDraft(row());
  expect(profileBody(legacy)).not.toHaveProperty("implementationPool");
  expect(profileBody({ ...legacy, implementationPool: null })?.implementationPool).toBeNull();
  expect(profileBody({ ...legacy, reviewPool: [" p/r "] })?.reviewPool).toEqual(["p/r"]);
  expect(profileBody({ ...legacy, implementationPool: ["p/i"] }, { implementationPool: " p/i2 " })?.implementationPool).toEqual(["p/i", "p/i2"]);

  const guided = profileBody({
    ...legacy,
    modelGuidance: [{ model: " p/i1 ", speed: " fast ", capability: " ", bestUse: " light edits " }, { model: "" }],
  })!;
  expect(guided.modelGuidance).toEqual([{ model: "p/i1", speed: "fast", bestUse: "light edits" }]);
  expect(guided.modelGuidance![0]).not.toHaveProperty("capability");
  expect(profileBody({ ...legacy, modelGuidance: [{ model: "", speed: "fast" }] })).toBeNull();
  expect(profileBody({ ...legacy, modelGuidance: [{ model: "p/i1" }] })).toBeNull();
  expect(profileBody({ ...legacy, modelGuidance: [{ model: "p/i1", speed: " ", capability: " ", bestUse: " " }] })).toBeNull();
  expect(profileBody({ ...legacy, modelGuidance: [{ model: "p/a", speed: "fast" }, { model: "p/a", capability: "strong" }] })).toBeNull();
  expect(profileBody({ ...legacy, modelGuidance: [{ model: `p/${"x".repeat(200)}`, speed: "fast" }] })).toBeNull();
  expect(profileBody({ ...legacy, modelGuidance: [{ model: "p/a", speed: "x".repeat(121) }] })).toBeNull();
  expect(
    profileBody({
      ...legacy,
      modelGuidance: Array.from({ length: 51 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" })),
    }),
  ).toBeNull();
});

test("empty explicit role pools need a hint or a typed id; inherited pools use the shared hint", () => {
  const open = profileDraft(row({ implementation: null, review: null, light: null }));
  const empty = { ...open, implementationPool: [] };
  expect(profileBody(empty)).toBeNull();
  expect(poolHint(empty)).toContain("implementation");
  expect(purposePoolHint(empty, "implementation")).toContain("Pick at least one");
  expect(profileBody(empty, { implementationPool: "p/i" })?.implementationPool).toEqual(["p/i"]);
  expect(purposePoolHint({ ...open, implementationPool: null }, "implementation")).toBeNull();

  const shared = { ...open, pool: [] };
  expect(poolHint(shared)).toContain("shared pool");
  expect(profileBody(shared)).toBeNull();
  expect(profileBody(shared, "p/shared")?.pool).toEqual(["p/shared"]);
  // An explicit group on every open purpose makes an empty shared pool harmless.
  expect(profileBody({ ...shared, implementationPool: null, reviewPool: null, lightPool: null })).not.toBeNull();
});

test("guidance hints name missing model ids, missing notes and duplicates, and ignore blank rows", () => {
  const base = { ...row(), implementation: null };
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "", speed: "fast" }] })).toContain("model id");
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "p/a" }] })).toContain("at least one of speed, capability or best use");
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "p/a", speed: " ", bestUse: " " }] })).toContain("at least one of speed, capability or best use");
  expect(guidanceHint({ ...base, modelGuidance: [{ model: `p/${"x".repeat(200)}`, speed: "fast" }] })).toContain("200 characters");
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "p/a", speed: "x".repeat(121) }] })).toContain("120 characters");
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "p/a", speed: "fast\u2028- fake policy line" }] })).toContain("single line");
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "p/a\u2029x", speed: "fast" }] })).toContain("single line");
  expect(profileBody({ ...base, implementation: null, modelGuidance: [{ model: "p/a", capability: "fast\tline" }] })).toBeNull();
  expect(guidanceHint({ ...base, modelGuidance: Array.from({ length: 51 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" })) })).toContain(
    "at most 50 guidance entries",
  );
  expect(
    profileBody({ ...base, implementation: null, modelGuidance: Array.from({ length: 50 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" })) }),
  ).not.toBeNull();
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "p/a", speed: "fast" }, { model: "p/a", capability: "strong" }] })).toContain(
    "only one guidance entry",
  );
  expect(guidanceHint({ ...base, modelGuidance: [{ model: "", speed: "" }, { model: " " }] })).toBeNull();
});
