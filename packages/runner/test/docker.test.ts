import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerConfig } from "../src/config";
import { DockerSandboxProvider } from "../src/sandbox/docker";
import { GUARD, GUARD_PROBE, type GuardProbeLimits } from "../src/sandbox/files";
import type { CreateSandbox } from "../src/sandbox/types";

// A `docker` script first on PATH stands in for the CLI: it records each argv NUL-separated and
// answers what `create()` waits for.
const FAKE_DOCKER = `#!/bin/sh
{ printf '%s\\0' "$@"; printf '\\n'; } >> "$FAKE_DOCKER_LOG"
case "$*" in
  "logs orch-egress-"*) echo "Accepting HTTP Socket connections" >&2 ;;
  *" cat /proc/1/cmdline") printf 'tini\\0-s\\0--\\0sleep\\0infinity\\0' ;;
  *" orch-probe "*)
    probes="$FAKE_DOCKER_LOG.probes"
    answer=$(head -n 1 "$probes")
    [ "$(wc -l < "$probes")" -eq 1 ] || { tail -n +2 "$probes" > "$probes.tmp" && mv "$probes.tmp" "$probes"; }
    case "$answer" in
      guarded | missing) echo "$answer" ;;
      *) echo "exec failed" >&2; exit "$answer" ;;
    esac ;;
esac
`;

let dir: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docker-"));
  writeFileSync(join(dir, "docker"), FAKE_DOCKER, { mode: 0o755 });
  process.env.PATH = `${dir}:${saved.PATH}`;
  process.env.FAKE_DOCKER_LOG = join(dir, "log");
});
afterEach(() => {
  process.env.PATH = saved.PATH;
  delete process.env.FAKE_DOCKER_LOG;
  rmSync(dir, { recursive: true, force: true });
});

const calls = () => readFileSync(join(dir, "log"), "utf8").split("\0\n").filter(Boolean).map((line) => line.split("\0"));
const execs = () => calls().filter((argv) => argv[0] === "exec");

const PROBE = ["exec", "-i", "-w", "/", "orch-run-RUN1", ...GUARD_PROBE];

/** `probes` answer the guard probe in turn (the last repeats): what the script prints, or an exit code. */
function create(probes: string[], guardProbe: Partial<GuardProbeLimits> = {}) {
  writeFileSync(join(dir, "log.probes"), `${probes.join("\n")}\n`);
  const logs: string[] = [];
  const config = { runnerId: "r1", dataDir: dir, ports: { mcp: 7802, broker: 7803, gateway: 7804 } } as unknown as RunnerConfig;
  const spec: CreateSandbox = {
    runId: "RUN1",
    image: "orch/sandbox-omp:latest",
    mounts: [],
    files: [],
    env: {},
    network: { mode: "gateway_only", allow: [] },
    cpus: 1,
    memoryMb: 512,
    log: (text) => logs.push(text),
  };
  return { sandbox: new DockerSandboxProvider(config, { guardProbe: { intervalMs: 1, ...guardProbe } }).create(spec), logs };
}

describe("DockerSandboxProvider", () => {
  test("exec runs argv through the guard, cwd and argv positional", async () => {
    const { sandbox, logs } = create(["guarded"]);
    await (await sandbox).exec(["sh", "-c", "echo $1; x", "a b"], "/work dir").exited;
    expect(execs().slice(1)).toEqual([
      PROBE,
      ["exec", "-i", "-w", "/work dir", "orch-run-RUN1", GUARD, "sh", "-c", "echo $1; x", "a b"],
    ]);
    expect(logs).toEqual([]);
  });

  test("an image without the guard is probed once, runs unguarded and says so in the run log", async () => {
    const { sandbox, logs } = create(["missing"]);
    const box = await sandbox;
    for (const cmd of ["a", "b"]) await box.exec([cmd], "/w").exited;
    expect(execs().slice(1)).toEqual([
      PROBE,
      ["exec", "-i", "-w", "/w", "orch-run-RUN1", "a"],
      ["exec", "-i", "-w", "/w", "orch-run-RUN1", "b"],
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("forbidden syscalls are not blocked");
  });

  test("a guard that cannot install its filter fails the run and removes the container", async () => {
    const { sandbox, logs } = create(["125", "guarded"]);
    await expect(sandbox).rejects.toThrow("syscall guard does not work (exit code 125: exec failed)");
    expect(execs().slice(1)).toEqual([PROBE]);
    expect(logs).toEqual([]);
    expect(calls()).toContainEqual(["rm", "-f", "orch-run-RUN1", "orch-egress-RUN1"]);
  });

  test("a guard probe that fails in between is retried", async () => {
    const { sandbox, logs } = create(["1", "guarded"]);
    await (await sandbox).exec(["a"], "/w").exited;
    expect(execs().slice(1)).toEqual([PROBE, PROBE, ["exec", "-i", "-w", "/w", "orch-run-RUN1", GUARD, "a"]]);
    expect(logs).toEqual([]);
  });

  test("a guard probe that keeps failing fails the run, never runs unguarded", async () => {
    const { sandbox, logs } = create(["1"], { totalMs: 1000, intervalMs: 50 });
    await expect(sandbox).rejects.toThrow("Could not check the sandbox for its syscall guard (exit code 1: exec failed)");
    expect(execs().length).toBeGreaterThan(2);
    expect(logs).toEqual([]);
    expect(calls()).toContainEqual(["rm", "-f", "orch-run-RUN1", "orch-egress-RUN1"]);
  });
});
