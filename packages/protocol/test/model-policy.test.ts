import { describe, expect, test } from "bun:test";
import { allowedModels, ModelPolicy, ModelProfileBody, taskModelsOf, TaskSettings, UpdateTaskBody } from "../src";

const OPEN = { implementation: null, review: null, light: null, pool: null };
const FIXED = { implementation: "p/impl", review: "p/review", light: "p/light" };

describe("allowedModels", () => {
  test.each([
    ["the manager picks any model", OPEN, null],
    ["one fixed purpose does not limit an open pool", { ...OPEN, review: "p/review" }, null],
    ["the pool first, then the fixed models, each once", { ...OPEN, review: "p/review", light: "p/a", pool: ["p/b", "p/a"] }, ["p/b", "p/a", "p/review"]],
    ["all fixed: the pool has no effect", { ...FIXED, pool: ["p/other"] }, ["p/impl", "p/review", "p/light"]],
    ["all fixed: neither has an open pool", { ...FIXED, pool: null }, ["p/impl", "p/review", "p/light"]],
  ])("%s", (_name, rules, allowed) => {
    expect(allowedModels(rules)).toEqual(allowed);
  });
});

test("an empty pool is only refused while the manager has something to pick", () => {
  for (const rules of [{ ...OPEN, pool: [] }, { ...FIXED, light: null, pool: [] }]) {
    expect(ModelPolicy.safeParse(rules).error?.issues[0]?.path).toEqual(["pool"]);
    expect(ModelProfileBody.safeParse({ name: "x", managerModel: "p/m", ...rules }).success).toBe(false);
  }
  expect(ModelPolicy.safeParse({ ...FIXED, pool: [] }).success).toBe(true);
  // A missing purpose must not read as "no limit".
  expect(ModelPolicy.safeParse({ implementation: "p/impl" }).success).toBe(false);
});

test("taskModelsOf gives a snapshot that settings and a models patch accept", () => {
  const profile = { id: "1", name: "Daily", managerModel: "p/m", ...FIXED, implementation: null, pool: ["p/a"] };
  const models = taskModelsOf(profile);
  expect(models).toEqual({
    managerModels: { model: "p/m", smolModel: "p/light" },
    modelPolicy: { profile: { id: "1", name: "Daily" }, implementation: null, review: "p/review", light: "p/light", pool: ["p/a"] },
  });
  expect(taskModelsOf({ ...profile, light: null }).managerModels).toEqual({ model: "p/m" });
  expect(TaskSettings.parse({ repos: [{ github: "acme/app" }], ...models })).toMatchObject(models);
  expect(UpdateTaskBody.parse({ models })).toEqual({ models });
});
