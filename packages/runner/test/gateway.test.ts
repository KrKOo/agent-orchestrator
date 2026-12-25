import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerConfig } from "../src/config";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import { ompVersion, startGateway } from "../src/gateway";

const FAKE_OMP = join(import.meta.dir, "fixtures", "fake-omp.ts");
let root: string;
let n = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gateway-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A free port on `host`, released for the fake omp child to bind. */
async function freePort(host: string): Promise<number> {
  const listener = Bun.listen({ hostname: host, port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

function config(hostBind: string, broker: number, gateway: number): RunnerConfig {
  return {
    serverUrl: "ws://127.0.0.1:7800/runner/ws",
    token: "t",
    runnerId: "runner-1",
    labels: [],
    maxConcurrentJobs: 1,
    maxManagers: 1,
    maxAssistants: 2,
    allowedRoots: [],
    acceptUntrusted: false,
    dataDir: root,
    skillDirs: [],
    commandDirs: [],
    ports: { mcp: 7802, broker, gateway },
    hostBind,
    git: {},
    sandbox: { provider: "docker", resources: DEFAULT_SANDBOX_RESOURCES },
  };
}

async function withEnv(env: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const canBindIpv6 = await (async () => {
  try {
    const listener = Bun.listen({ hostname: "::1", port: 0, socket: { data() {} } });
    listener.stop(true);
    return true;
  } catch {
    return false;
  }
})();

async function checkGatewayHost(hostBind: string): Promise<void> {
  const broker = await freePort(hostBind);
  const gateway = await freePort(hostBind);
  const log = join(root, `argv-${n++}.jsonl`);
  const bin = join(root, `bin-${n++}`);
  mkdirSync(bin);
  symlinkSync(FAKE_OMP, join(bin, "omp"));
  writeFileSync(log, "");
  await withEnv({ PATH: `${bin}:${process.env.PATH}`, FAKE_OMP_LOG: log, NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" }, async () => {
    const gw = await startGateway(config(hostBind, broker, gateway));
    try {
      expect(await gw.listGatewayModels([])).toEqual([{ id: "fake/model", name: "Fake Model" }]);
    } finally {
      await gw.stop();
    }
  });
  const argv = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  const expected = hostBind.includes(":") ? `[${hostBind}]` : hostBind;
  expect(argv).toContainEqual(["auth-broker", "serve", `--bind=${expected}:${broker}`]);
  expect(argv).toContainEqual(["auth-gateway", "serve", `--bind=${expected}:${gateway}`]);
  expect(argv).toContainEqual(["auth-gateway", "token"]);
}

describe("startGateway host formatting", () => {
  test("binds and checks an IPv4 host", async () => {
    await checkGatewayHost("127.0.0.1");
  });

  test("binds and checks a DNS host", async () => {
    await checkGatewayHost("localhost");
  });

  test.skipIf(!canBindIpv6)("binds and checks an IPv6 host", async () => {
    await checkGatewayHost("::1");
  });
});

describe("omp environment", () => {
  test("no omp process the runner starts sees ORCH_RUNNER_TOKEN", async () => {
    const broker = await freePort("127.0.0.1");
    const gateway = await freePort("127.0.0.1");
    const envLog = join(root, `env-${n++}.jsonl`);
    const bin = join(root, `bin-${n++}`);
    mkdirSync(bin);
    symlinkSync(FAKE_OMP, join(bin, "omp"));
    writeFileSync(envLog, "");
    const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_OMP_ENV_LOG: envLog, ORCH_RUNNER_TOKEN: "runner-secret", NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" };
    await withEnv(env, async () => {
      expect(await ompVersion()).toBe("0.0.0-fake");
      const gw = await startGateway(config("127.0.0.1", broker, gateway));
      await gw.stop();
    });
    const seen = readFileSync(envLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; runnerToken: string | null });
    expect(seen.map((s) => s.args[0])).toEqual(expect.arrayContaining(["--version", "auth-broker", "auth-gateway"]));
    expect(seen.filter((s) => s.runnerToken !== null)).toEqual([]);
  });
});