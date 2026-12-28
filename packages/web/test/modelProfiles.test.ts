import { describe, expect, test } from "bun:test";
import type { ModelProfileRow } from "@orch/protocol";
import { EMPTY_PROFILE, namedModels, poolHint, poolText, profileBody, profileDraft, profileSummary, selectedProfile, unavailableHint } from "../src/modelProfiles";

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
  // The fixed models are allowed for the open purposes too.
  expect(poolText(row())).toBe("p/a, p/b, p/impl, p/m");
  expect(profileSummary(row({ implementation: "p/a", light: "p/a", pool: ["p/a"] }))).toContain("picks from 1 model");
  expect(profileSummary(row({ pool: null }))).toContain("picks from any model");
  expect(poolText(row({ pool: null }))).toBe("any model");
  expect(poolText(row(ALL_FIXED))).toBeNull();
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
