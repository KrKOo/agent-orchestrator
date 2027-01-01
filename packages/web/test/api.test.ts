import { describe, expect, test } from "bun:test";
import { api } from "../src/api";

interface FetchCall {
  path: string;
  init: RequestInit | undefined;
}

/** Captures `fetch` calls and answers each with the given JSON body and status. */
async function withFetch(status: number, body: unknown, run: (calls: FetchCall[]) => Promise<void>): Promise<void> {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ path: String(input), init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const TASK = { id: "t1", title: "T", status: "active", createdBy: "u", settings: {}, integration: {}, scratchRepo: null, copies: {}, managerRunId: null, inboxAckedSeq: 0, createdAt: 0, updatedAt: 0 };
const SETTINGS = { repos: [{ github: "acme/app" }], interventions: "manager", merge: "auto", autoMergeFinal: false, allowNetworkModes: [], maxParallelRuns: 3, managerModels: { model: "m" } } as never;
const bodyOf = (call: FetchCall) => JSON.parse(call.init!.body as string) as Record<string, unknown>;

describe("api.createTask", () => {
  test("a task without files sends the same body as before, bound to the account", () =>
    withFetch(200, TASK, async (calls) => {
      await api.createTask({ title: "T", message: "m", settings: SETTINGS }, { account: "1001" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.path).toBe("/api/tasks");
      expect(calls[0]!.init!.method).toBe("POST");
      expect(Object.keys(bodyOf(calls[0]!)).toSorted()).toEqual(["message", "settings", "title"]);
      expect(calls[0]!.init!.headers).toEqual({ "content-type": "application/json", "X-Orch-Account": "1001" });
    }));

  test("attachmentIds go with the create only when there are any, in selection order, under the account", () =>
    withFetch(200, TASK, async (calls) => {
      await api.createTask({ title: "T", message: "m", settings: SETTINGS }, { account: "none", attachmentIds: ["b", "a"] });
      expect(bodyOf(calls[0]!)).toMatchObject({ attachmentIds: ["b", "a"] });
      expect(calls[0]!.init!.headers).toEqual({ "content-type": "application/json", "X-Orch-Account": "none" });
      // An empty list is "no files": the field is left out, so the server sees the old shape.
      await api.createTask({ title: "T", message: "m", settings: SETTINGS }, { account: "none", attachmentIds: [] });
      expect(bodyOf(calls[1]!)).not.toHaveProperty("attachmentIds");
    }));

  test("other api methods send no account header and keep their headers as before", () =>
    withFetch(200, TASK, async (calls) => {
      await api.updateTask("t1", { title: "N" });
      expect(calls[0]!.init!.headers).toEqual({ "content-type": "application/json" });
      await api.listTasks();
      expect(calls[1]!.init!.headers).toBeUndefined();
    }));
});
