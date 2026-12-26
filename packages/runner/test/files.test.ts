import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerConfig } from "../src/config";
import { startMcpServer } from "../src/mcp-output";
import { GUARD, GUARD_PROBE, hostPort, hostUrl, isSandboxReady, probeGuard } from "../src/sandbox/files";
import { type Sandbox, sinkToWritable } from "../src/sandbox/types";

describe("hostPort", () => {
  test("brackets IPv6 literals only", () => {
    expect(hostPort("10.0.0.5", 7804)).toBe("10.0.0.5:7804");
    expect(hostPort("fd00::5", 7804)).toBe("[fd00::5]:7804");
    expect(hostPort("host.docker.internal", 7804)).toBe("host.docker.internal:7804");
  });
});

describe("hostUrl", () => {
  test("brackets IPv6 literals only", () => {
    expect(hostUrl("10.0.0.5", 7804)).toBe("http://10.0.0.5:7804");
    expect(hostUrl("fd00::5", 7804)).toBe("http://[fd00::5]:7804");
    expect(hostUrl("host.docker.internal", 7804)).toBe("http://host.docker.internal:7804");
  });
});

describe("isSandboxReady", () => {
  test.each([
    ["tini", "tini\0-s\0--\0sleep\0infinity\0", true],
    ["tini by full path", "/usr/bin/tini\0-s\0--\0sleep\0infinity\0", true],
    ["plain sleep (image without tini)", "sleep\0infinity\0", true],
    ["entrypoint still preparing $HOME", "/bin/sh\0/usr/local/bin/orch-entry\0sleep\0infinity\0", false],
    ["guard about to run the entrypoint", `${GUARD}\0/usr/local/bin/orch-entry\0sleep\0infinity\0`, false],
    ["entrypoint run under tini by a custom image", "tini\0--\0/usr/local/bin/orch-entry\0sleep\0infinity\0", false],
    ["empty output", "", false],
  ])("%s", (_name, cmdline, ready) => {
    expect(isSandboxReady(cmdline)).toBe(ready);
  });
});

describe("probeGuard", () => {
  /** Answers each exec with the real probe script, locally, against the next stand-in for the guard (the last repeats). */
  function sandbox(...guards: string[]) {
    const seen = { execs: 0, kills: 0, logs: [] as string[] };
    const exec: Sandbox["exec"] = (argv, cwd) => {
      const guard = guards[Math.min(seen.execs++, guards.length - 1)]!;
      expect(argv).toEqual(GUARD_PROBE);
      const proc = Bun.spawn([...argv.slice(0, -1), guard], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const kill = () => {
        seen.kills++;
        proc.kill();
      };
      return { stdin: sinkToWritable(proc.stdin), stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill };
    };
    const probe = (limits = {}) => probeGuard({ exec }, (text) => seen.logs.push(text), { totalMs: 2000, attemptMs: 2000, intervalMs: 1, ...limits });
    return { probe, seen };
  }
  let dir: string;
  const script = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "probe-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("an installed guard is used, a missing one is logged", async () => {
    const installed = sandbox("/usr/bin/env"); // like the guard, execs its arguments
    expect(await installed.probe()).toEqual([GUARD]);
    expect(installed.seen).toEqual({ execs: 1, kills: 0, logs: [] });
    const missing = sandbox("/nonexistent/orch-guard");
    expect(await missing.probe()).toEqual([]);
    expect(missing.seen).toMatchObject({ execs: 1, logs: [expect.stringContaining("forbidden syscalls are not blocked")] });
  });

  test("a hanging attempt is killed and retried", async () => {
    const { probe, seen } = sandbox(script("hang", "exec sleep 30"), "/usr/bin/env");
    expect(await probe({ totalMs: 4000, attemptMs: 1000 })).toEqual([GUARD]);
    expect(seen).toEqual({ execs: 2, kills: 1, logs: [] });
  });

  test("an exec that never answers fails after the bound", async () => {
    const { probe, seen } = sandbox(script("hang2", "exec sleep 30"));
    await expect(probe({ totalMs: 60, attemptMs: 40 })).rejects.toThrow("Could not check the sandbox for its syscall guard (no answer within 40 ms)");
    expect(seen.kills).toBe(seen.execs);
    expect(seen.logs).toEqual([]);
  });
});

describe("startMcpServer", () => {
  test("hands sandboxes a URL on the provider's sandbox host", async () => {
    const config = { hostBind: "127.0.0.1", ports: { mcp: 7861, broker: 7862, gateway: 7863 } } as RunnerConfig;
    const mcp = await startMcpServer(config, "10.0.0.5");
    try {
      const { url } = mcp.registerRun("RUN1", { submitOutput: () => null, reportFinding: () => null });
      expect(url).toBe("http://10.0.0.5:7861/mcp/RUN1");
    } finally {
      await mcp.stop();
    }
  });
});
