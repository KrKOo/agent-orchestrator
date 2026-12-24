import { describe, expect, test } from "bun:test";
import type { RunnerRpcCall } from "@orch/protocol";
import { PatCredentials } from "../src/github/credentials";
import { handleRunnerRpc, RunnerSession } from "../src/ws/runner";
import { addRun, addRunner, FakeLink, flowDef, testDeps } from "./helpers";

interface Recorded {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

function fakeGitHub(): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      url,
      auth: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (url.endsWith("/repos/o/r")) return Response.json({ default_branch: "trunk" });
    if (url.endsWith("/repos/o/r/pulls")) return Response.json({ html_url: "https://github.com/o/r/pull/9", number: 9 }, { status: 201 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetch: fn as typeof fetch, calls };
}

const tokenCall = (runId: string): RunnerRpcCall => ({
  t: "rpc.call",
  rpcId: "c1",
  method: "github.token",
  params: { runId, repo: "o/r", access: "write" },
});

const prCall = (runId: string): RunnerRpcCall => ({
  t: "rpc.call",
  rpcId: "c2",
  method: "github.createPullRequest",
  params: { runId, repo: "o/r", head: "orch/abc", base: null, title: "feat: x", body: "body", draft: true },
});

describe("runner RPC authorization", () => {
  test("the runner holding an active owner run gets the token", async () => {
    const deps = testDeps({ credentials: new PatCredentials("ghp_secret") });
    const runId = addRun(deps, { status: "running", runnerId: "r1" });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId))).toEqual({
      t: "rpc.result",
      rpcId: "c1",
      ok: true,
      result: { token: "ghp_secret" },
    });
  });

  test("forbidden for another runner, untrusted runs, finished runs and unknown runs", async () => {
    const deps = testDeps({ credentials: new PatCredentials("ghp_secret") });
    const held = addRun(deps, { status: "running", runnerId: "r1" });
    const untrusted = addRun(deps, { status: "running", runnerId: "r1", trust: "untrusted" });
    const finished = addRun(deps, { status: "cancelled", runnerId: "r1" });
    const forbidden = { t: "rpc.result", ok: false, error: "forbidden" };
    expect(await handleRunnerRpc(deps, "r2", tokenCall(held))).toMatchObject(forbidden);
    expect(await handleRunnerRpc(deps, "r1", tokenCall(untrusted))).toMatchObject(forbidden);
    expect(await handleRunnerRpc(deps, "r1", tokenCall(finished))).toMatchObject(forbidden);
    expect(await handleRunnerRpc(deps, "r1", tokenCall("nope"))).toMatchObject(forbidden);
    expect(await handleRunnerRpc(deps, "r1", prCall(untrusted))).toMatchObject({ ...forbidden, rpcId: "c2" });
  });

  test("missing credentials surface as an RPC error, not a crash", async () => {
    const deps = testDeps();
    const runId = addRun(deps, { status: "running", runnerId: "r1" });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId))).toEqual({
      t: "rpc.result",
      rpcId: "c1",
      ok: false,
      error: "GitHub credentials not configured",
    });
  });

  test("createPullRequest resolves the default branch when base is null", async () => {
    const gh = fakeGitHub();
    const deps = testDeps({ credentials: new PatCredentials("ghp_secret"), fetch: gh.fetch });
    const runId = addRun(deps, { status: "running", runnerId: "r1" });
    expect(await handleRunnerRpc(deps, "r1", prCall(runId))).toEqual({
      t: "rpc.result",
      rpcId: "c2",
      ok: true,
      result: { url: "https://github.com/o/r/pull/9", number: 9 },
    });
    expect(gh.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET https://gh.test/repos/o/r", "POST https://gh.test/repos/o/r/pulls"]);
    expect(gh.calls[1]).toMatchObject({
      auth: "Bearer ghp_secret",
      body: { title: "feat: x", body: "body", head: "orch/abc", base: "trunk", draft: true },
    });
  });

  describe("createPullRequest when creation fails", () => {
    const LOOKUP = `GET https://gh.test/repos/o/r/pulls?state=open&head=${encodeURIComponent("o:orch/abc")}&base=trunk`;
    const pull = (number: number, headRepo: string) => ({
      number,
      html_url: `https://github.com/o/r/pull/${number}`,
      head: { repo: { full_name: headRepo } },
      base: { repo: { full_name: "o/r" } },
    });
    /** Creation answers `status`, the lookup `lookup()`. */
    async function create(base: string | null, status: number, lookup: () => Response) {
      const calls: string[] = [];
      const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const call = `${init?.method ?? "GET"} ${String(input)}`;
        calls.push(call);
        if (call === "GET https://gh.test/repos/o/r") return Response.json({ default_branch: "trunk" });
        if (call === "POST https://gh.test/repos/o/r/pulls") return Response.json({ message: "creation refused" }, { status });
        return lookup();
      };
      const deps = testDeps({ credentials: new PatCredentials("ghp_secret"), fetch: fetchFn as typeof fetch });
      const runId = addRun(deps, { status: "running", runnerId: "r1" });
      const call = prCall(runId);
      if (call.method !== "github.createPullRequest") throw new Error("unexpected call");
      return { result: await handleRunnerRpc(deps, "r1", { ...call, params: { ...call.params, base } }), calls };
    }
    const refused = (status: number) => ({ ok: false, error: `GitHub POST /repos/o/r/pulls → ${status}: creation refused` });

    test("a duplicate returns the open pull request, also for a null base", async () => {
      for (const base of ["trunk", null]) {
        const { result, calls } = await create(base, 422, () => Response.json([pull(8, "o/fork"), pull(7, "o/r")]));
        expect(result).toEqual({ t: "rpc.result", rpcId: "c2", ok: true, result: { url: "https://github.com/o/r/pull/7", number: 7 } });
        const resolved = base === null ? ["GET https://gh.test/repos/o/r"] : [];
        expect(calls).toEqual([...resolved, "POST https://gh.test/repos/o/r/pulls", LOOKUP]);
      }
    });

    test("a 422 without an open pull request of its own, or with a failed lookup, keeps the creation error", async () => {
      const lookups = [
        () => Response.json([]),
        () => Response.json([pull(8, "o/fork")]),
        () => Response.json({ message: "lookup broke" }, { status: 500 }),
      ];
      for (const lookup of lookups) {
        const { result, calls } = await create("trunk", 422, lookup);
        expect(result).toMatchObject(refused(422));
        expect(calls.at(-1)).toBe(LOOKUP);
      }
    });

    test("another creation error fails without a lookup", async () => {
      for (const status of [403, 409, 500]) {
        const { result, calls } = await create("trunk", status, () => Response.json([pull(7, "o/r")]));
        expect(result).toMatchObject(refused(status));
        expect(calls).toEqual(["POST https://gh.test/repos/o/r/pulls"]);
      }
    });
  });

  test("rpc.call over the session replies with rpc.result on the same link", async () => {
    const deps = testDeps({ credentials: new PatCredentials("ghp_secret") });
    addRunner(deps, "r2");
    const runId = addRun(deps, { status: "running", runnerId: "r1" });
    const link = new FakeLink();
    await new RunnerSession(deps, "r2", link).handle(JSON.stringify(tokenCall(runId)));
    expect(link.sent).toEqual([{ t: "rpc.result", rpcId: "c1", ok: false, error: "forbidden" }]);
  });

  describe("github_repo workspaces", () => {
    const def = (repo: string, access: "rw" | "ro" = "rw") =>
      flowDef({ workspace: { kind: "github_repo", repo, access }, steps: [{ id: "p", name: "P", kind: "prompt", prompt: "x" }] });
    const tokenFor = (runId: string, repo: string, access: "read" | "write") =>
      ({
        t: "rpc.call",
        rpcId: "gh",
        method: "github.token",
        params: { runId, repo, access },
      }) as RunnerRpcCall;
    const prFor = (runId: string, repo: string) =>
      ({
        t: "rpc.call",
        rpcId: "pr",
        method: "github.createPullRequest",
        params: { runId, repo, head: "orch/abc", base: null, title: "t", body: "b", draft: false },
      }) as RunnerRpcCall;

    test("own repo gets read and write tokens, case-insensitively", async () => {
      const deps = testDeps({ credentials: new PatCredentials("ghp_secret") });
      const runId = addRun(deps, { status: "running", runnerId: "r1", definition: def("Acme/App") });
      expect(await handleRunnerRpc(deps, "r1", tokenFor(runId, "acme/app", "read"))).toMatchObject({ ok: true });
      expect(await handleRunnerRpc(deps, "r1", tokenFor(runId, "ACME/APP", "write"))).toMatchObject({ ok: true });
    });

    test("another repo gets no token and no PR", async () => {
      const gh = fakeGitHub();
      const deps = testDeps({ credentials: new PatCredentials("ghp_secret"), fetch: gh.fetch });
      const runId = addRun(deps, { status: "running", runnerId: "r1", definition: def("acme/app") });
      expect(await handleRunnerRpc(deps, "r1", tokenFor(runId, "acme/other", "read"))).toMatchObject({ ok: false, error: "forbidden" });
      expect(await handleRunnerRpc(deps, "r1", prFor(runId, "acme/other"))).toMatchObject({ ok: false, error: "forbidden" });
      expect(gh.calls).toEqual([]);
    });

    test("read-only access gets read tokens only", async () => {
      const gh = fakeGitHub();
      const deps = testDeps({ credentials: new PatCredentials("ghp_secret"), fetch: gh.fetch });
      const runId = addRun(deps, { status: "running", runnerId: "r1", definition: def("acme/app", "ro") });
      expect(await handleRunnerRpc(deps, "r1", tokenFor(runId, "acme/app", "read"))).toMatchObject({ ok: true });
      expect(await handleRunnerRpc(deps, "r1", tokenFor(runId, "acme/app", "write"))).toMatchObject({ ok: false, error: "forbidden" });
      expect(await handleRunnerRpc(deps, "r1", prFor(runId, "acme/app"))).toMatchObject({ ok: false, error: "forbidden" });
      expect(gh.calls).toEqual([]);
    });

    test("local_path owner runs keep their unrestricted token", async () => {
      const deps = testDeps({ credentials: new PatCredentials("ghp_secret") });
      const runId = addRun(deps, { status: "running", runnerId: "r1" });
      expect(await handleRunnerRpc(deps, "r1", tokenFor(runId, "someone/else", "write"))).toMatchObject({ ok: true });
    });
  });
});
