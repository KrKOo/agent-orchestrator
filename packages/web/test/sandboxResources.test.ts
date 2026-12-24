import { FlowDefinition } from "@orch/protocol";
import { describe, expect, test } from "bun:test";
import { sandboxResourcesText, withSandboxResource } from "../src/sandboxResources";

const def = FlowDefinition.parse({
  name: "f",
  workspace: { kind: "local_path", path: "/repo" },
  harness: { id: "omp", model: "m" },
  sandbox: { cpus: 2, memoryMb: 4096 },
  steps: [{ id: "p", name: "P", kind: "prompt", prompt: "go" }],
});

describe("withSandboxResource", () => {
  test("sets one field and keeps the rest of the sandbox", () => {
    expect(withSandboxResource(def, "cpus", "0.5").sandbox).toEqual({ ...def.sandbox, cpus: 0.5 });
  });

  test("returning to the saved value gives the saved JSON text, which the editor compares to detect edits", () => {
    for (const [field, saved] of [["cpus", "2"], ["memoryMb", "4096"]] as const) {
      for (const between of ["3", ""]) {
        const back = withSandboxResource(withSandboxResource(def, field, between), field, saved);
        expect(JSON.stringify(back), `${field} via "${between}"`).toBe(JSON.stringify(def));
      }
    }
  });

  test("clearing a field removes its key, so neither the JSON tab nor the saved flow has it", () => {
    const cleared = withSandboxResource(def, "cpus", "");
    expect(cleared.sandbox).not.toHaveProperty("cpus");
    expect(cleared.sandbox.memoryMb).toBe(4096);
    const both = withSandboxResource(cleared, "memoryMb", "");
    expect(Object.keys(both.sandbox).sort()).toEqual(["image", "network", "provider"]);
    expect(FlowDefinition.parse(both)).toEqual(both);
    expect(withSandboxResource(both, "memoryMb", "512").sandbox.memoryMb).toBe(512);
  });
});

test("sandboxResourcesText names the runner's default for unset fields", () => {
  expect(sandboxResourcesText({})).toBe("the runner's default");
  expect(sandboxResourcesText({ cpus: 2 })).toBe("2 CPUs · runner default memory");
  expect(sandboxResourcesText({ memoryMb: 512 })).toBe("runner default CPUs · 512 MB memory");
  expect(sandboxResourcesText({ cpus: 2, memoryMb: 512 })).toBe("2 CPUs · 512 MB memory");
});
