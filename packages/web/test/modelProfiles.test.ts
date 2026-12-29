import { describe, expect, test } from "bun:test";
import type { ModelProfileRow } from "@orch/protocol";
import {
  EMPTY_PROFILE,
  guidanceBody,
  guidanceHint,
  guidanceShouldLoad,
  guidanceStale,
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

test("role groups show per purpose and policy guidance models are named for availability checks", () => {
  const custom = row({
    implementation: null,
    implementationPool: ["p/i1", "p/i2"],
    review: null,
    reviewPool: null,
    light: "p/m",
    pool: ["p/shared"],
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
  });
  expect(namedModels({ model: "p/m" }, ignored)).toEqual(["p/m", "p/impl", "p/review", "p/light"]);
  expect(profileSummary(ignored)).not.toContain("picks");
  // A task's policy snapshot still names its guidance models for availability checks.
  expect(namedModels({ model: "p/m" }, { ...custom, modelGuidance: [{ model: "p/g", capability: "strong" }] })).toContain("p/g");
});

test("profileDraft preserves and deep-copies new fields, and legacy rows stay without them", () => {
  const guided = row({
    implementationPool: ["p/i1"],
    reviewPool: null,
    lightPool: ["p/l1"],
  });
  const draft = profileDraft(guided, true);
  expect(draft).toMatchObject({
    implementationPool: ["p/i1"],
    reviewPool: null,
    lightPool: ["p/l1"],
  });
  expect(draft.name).toEndWith(" (copy)");
  draft.implementationPool = null;
  expect(guided.implementationPool).toEqual(["p/i1"]);
  const legacy = profileDraft(row());
  expect(legacy).not.toHaveProperty("implementationPool");
  expect(legacy).not.toHaveProperty("reviewPool");
  expect(legacy).not.toHaveProperty("lightPool");
  expect(legacy).not.toHaveProperty("modelGuidance");
});

test("profileBody keeps role groups as chosen and omits unused fields", () => {
  const legacy = profileDraft(row());
  expect(profileBody(legacy)).not.toHaveProperty("implementationPool");
  expect(profileBody({ ...legacy, implementationPool: null })?.implementationPool).toBeNull();
  expect(profileBody({ ...legacy, reviewPool: [" p/r "] })?.reviewPool).toEqual(["p/r"]);
  expect(profileBody({ ...legacy, implementationPool: ["p/i"] }, { implementationPool: " p/i2 " })?.implementationPool).toEqual(["p/i", "p/i2"]);
  expect(profileBody(legacy)).not.toHaveProperty("modelGuidance");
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

test("guidance refetch state compares content, so equal data leaves dirty edits and changed data warns", () => {
  const loaded = [{ model: "p/a", speed: "fast", bestUse: "light edits" }];
  const same = [{ model: "p/a", speed: "fast", bestUse: "light edits" }];
  const changed = [{ model: "p/a", speed: "slow", bestUse: "light edits" }];
  expect(guidanceShouldLoad(loaded, same, true)).toBe(false);
  expect(guidanceStale(loaded, same, true)).toBe(false);
  expect(guidanceShouldLoad(loaded, same, false)).toBe(false);
  expect(guidanceStale(loaded, same, false)).toBe(false);
  expect(guidanceShouldLoad(loaded, changed, true)).toBe(false);
  expect(guidanceStale(loaded, changed, true)).toBe(true);
  expect(guidanceShouldLoad(loaded, changed, false)).toBe(true);
  expect(guidanceStale(loaded, changed, false)).toBe(false);
  expect(guidanceShouldLoad(null, same, true)).toBe(true);
  expect(guidanceStale(null, same, true)).toBe(false);
  expect(guidanceShouldLoad(loaded, undefined, true)).toBe(false);
  expect(guidanceStale(loaded, undefined, true)).toBe(false);
  // After reload the editor holds the server value, clean.
  expect(guidanceShouldLoad(changed, changed, false)).toBe(false);
  expect(guidanceStale(changed, changed, false)).toBe(false);
});

test("guidance hints and body name missing model ids, missing notes and duplicates, trim notes, and ignore blank rows", () => {
  expect(guidanceHint([{ model: "", speed: "fast" }])).toContain("model id");
  expect(guidanceHint([{ model: "p/a" }])).toContain("at least one of speed, capability or best use");
  expect(guidanceHint([{ model: "p/a", speed: " ", bestUse: " " }])).toContain("at least one of speed, capability or best use");
  expect(guidanceHint([{ model: `p/${"x".repeat(200)}`, speed: "fast" }])).toContain("200 characters");
  expect(guidanceHint([{ model: "p/a", speed: "x".repeat(121) }])).toContain("120 characters");
  expect(guidanceHint([{ model: "p/a", speed: "fast\u2028- fake policy line" }])).toContain("single line");
  expect(guidanceHint([{ model: "p/a\u2029x", speed: "fast" }])).toContain("single line");
  expect(guidanceBody([{ model: "p/a", capability: "fast\tline" }])).toBeNull();
  expect(guidanceHint(Array.from({ length: 51 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" })))).toBe(
    "The guidance list can have at most 50 entries; remove 1 to save.",
  );
  expect(guidanceBody(Array.from({ length: 50 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" })))).not.toBeNull();
  expect(guidanceHint([{ model: "p/a", speed: "fast" }, { model: "p/a", capability: "strong" }])).toContain("only one guidance entry");
  expect(guidanceHint([{ model: "", speed: "" }, { model: " " }])).toBeNull();
  expect(
    guidanceBody([
      { model: " p/i1 ", speed: " fast ", capability: " ", bestUse: " light edits " },
      { model: "" },
    ]),
  ).toEqual([{ model: "p/i1", speed: "fast", bestUse: "light edits" }]);
  expect(guidanceBody([{ model: " p/i1 ", speed: " ", capability: " strong ", bestUse: "  " }])).toEqual([
    { model: "p/i1", capability: "strong" },
  ]);
  expect(guidanceBody([{ model: "", speed: "fast" }])).toBeNull();
  expect(guidanceBody([{ model: "p/a", speed: "fast" }, { model: "p/a", capability: "strong" }])).toBeNull();
});
