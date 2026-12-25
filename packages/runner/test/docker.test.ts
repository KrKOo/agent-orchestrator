import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { RunnerConfig } from "../src/config";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import { DockerSandboxProvider } from "../src/sandbox/docker";
import { type CreateSandbox, SandboxLeftError } from "../src/sandbox/types";

// A `docker` script on PATH stands in for the CLI: it answers from files in `root`, and Docker is never invoked.
let root: string;
const path = process.env.PATH;
const NO_CONTAINER = "Error response from daemon: No such container: x";
const BUSY = "Error response from daemon: removal of container y failed: device busy";

/** Writes an executable into `root`; `broken` cannot be started, since its interpreter does not exist. */
const executable = (name: string, text: string) => {
  writeFileSync(join(root, name), text);
  chmodSync(join(root, name), 0o755);
};
const installDocker = () => {
  executable("broken", "#!/nonexistent/interpreter\n");
  executable(
    "docker",
    `#!/bin/sh
cd "${root}" || exit 1
echo "$1" >> calls
# From the end of this command on, docker cannot be started.
if [ "$1" = "$(cat last)" ]; then mv -f broken docker; fi
case "$1" in
  ps) cat ps; exit "$(cat ps.code)" ;;
  rm) cat rm.err >&2; [ ! -s rm.err ] ;;
  run) exit "$(cat run.code)" ;;
  logs) echo "Accepting HTTP Socket connections" >&2 ;;
  exec) printf 'sleep\\0infinity\\0' ;;
  network) exit "$(cat network.code)" ;;
esac
`,
  );
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "docker-"));
  process.env.PATH = `${root}${delimiter}${path}`;
});

afterAll(() => {
  process.env.PATH = path;
  rmSync(root, { recursive: true, force: true });
});

const answers = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
};
beforeEach(() => {
  installDocker();
  answers({ ps: "", "ps.code": "0", "rm.err": "", "run.code": "0", "network.code": "0", last: "", calls: "" });
});

const provider = () => {
  const config: RunnerConfig = {
    serverUrl: "ws://127.0.0.1:1/runner/ws",
    token: "t",
    runnerId: "r1",
    labels: [],
    maxConcurrentJobs: 1,
    maxManagers: 1,
    maxAssistants: 2,
    allowedRoots: [],
    acceptUntrusted: false,
    dataDir: join(root, "data"),
    skillDirs: [],
    commandDirs: [],
    ports: { mcp: 7802, broker: 7803, gateway: 7804 },
    hostBind: "127.0.0.1",
    git: {},
    sandbox: { provider: "docker", resources: DEFAULT_SANDBOX_RESOURCES },
  };
  return new DockerSandboxProvider(config);
};
const spec: CreateSandbox = {
  runId: "run1",
  image: "i",
  mounts: [],
  files: [],
  env: {},
  network: { mode: "gateway_only", allow: [] },
  cpus: 1,
  memoryMb: 512,
  log: () => {},
};

/** stderr of `docker rm -f`, and whether every container is gone then. */
const removals: [string, boolean][] = [
  ["", true],
  [`${NO_CONTAINER}\n${NO_CONTAINER}\n`, true],
  // One container missing says nothing about the other.
  [`${BUSY}\n${NO_CONTAINER}\n`, false],
  ["Cannot connect to the Docker daemon\n", false],
];

test.each(removals)("destroy, reap and a failed create after `docker rm` said %j: gone is %p", async (stderr, gone) => {
  const sandbox = await provider().create(spec);
  answers({ "rm.err": stderr, ps: "c1\n" });
  expect(await sandbox.destroy()).toBe(gone);
  expect(await provider().reap()).toBe(gone);
  answers({ "run.code": "125" });
  const error = await provider().create(spec).catch((err: unknown) => err);
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof SandboxLeftError).toBe(!gone);
  expect((error as Error).message).toContain("docker run failed (125)");
});

test("docker that cannot be started for the cleanup: the sandbox counts as left, and the cause of a failed create stays", async () => {
  const sandbox = await provider().create(spec);
  answers({ last: "ps" });
  await provider().reap();
  expect(await sandbox.destroy()).toBe(false);

  installDocker();
  answers({ last: "run", "run.code": "125" });
  const error = await provider().create(spec).catch((err: unknown) => err);
  expect(error).toBeInstanceOf(SandboxLeftError);
  expect((error as Error).message).toContain("docker run failed (125)");
  expect((error as Error).cause).toBeInstanceOf(Error);
});

test.each([["rm"], ["network"]])("docker cannot be started anymore after `docker %s`: the containers are gone all the same", async (last) => {
  const sandbox = await provider().create(spec);
  answers({ last, calls: "" });
  expect(await sandbox.destroy()).toBe(true);
  expect(readFileSync(join(root, "calls"), "utf8")).toBe(last === "rm" ? "rm\n" : "rm\nnetwork\n");
});

test("a network that cannot be removed does not keep the volume", async () => {
  const sandbox = await provider().create(spec);
  answers({ "network.code": "1", calls: "" });
  expect(await sandbox.destroy()).toBe(true);
  expect(readFileSync(join(root, "calls"), "utf8")).toBe("rm\nnetwork\nvolume\n");
});

test("reap: nothing is left without containers, and nothing is known without docker", async () => {
  expect(await provider().reap()).toBe(true);
  answers({ "ps.code": "1" });
  expect(await provider().reap()).toBe(false);
});
