import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConfigEnv, loadConfig, resolveKubernetesConfig } from "../src/config";
import { DEFAULT_SANDBOX_IMAGE } from "@orch/protocol";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import { EGRESS_IMAGE } from "../src/sandbox/docker";

let root: string;
let n = 0;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "runner-config-")));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const noCluster: ConfigEnv = { env: {}, readNamespace: () => undefined };
const inCluster: ConfigEnv = { env: { POD_IP: "10.1.2.3", NODE_NAME: "node-a" }, readNamespace: () => "orch" };

/** Writes a runner config with a fresh dataDir and loads it. */
async function load(over: Record<string, unknown>, configEnv: ConfigEnv = inCluster) {
  const path = join(root, `runner-${n++}.json`);
  writeFileSync(path, JSON.stringify({ token: "t", runnerId: "runner-1", dataDir: join(root, `data-${n}`), skillDirs: [], ...over }));
  return loadConfig(path, configEnv);
}

const kube = (over: Record<string, unknown> = {}) => ({ hostBind: "0.0.0.0", sandbox: { provider: "kubernetes", ...over } });

describe("loadConfig token", () => {
  test("ORCH_RUNNER_TOKEN overrides the file's token", async () => {
    const config = await load({ token: "from-file" }, { ...noCluster, env: { ORCH_RUNNER_TOKEN: "from-env" } });
    expect(config.token).toBe("from-env");
  });

  test("ORCH_RUNNER_TOKEN alone is enough", async () => {
    const config = await load({ token: undefined }, { ...noCluster, env: { ORCH_RUNNER_TOKEN: "from-env" } });
    expect(config.token).toBe("from-env");
  });

  test("an empty ORCH_RUNNER_TOKEN keeps the file's token", async () => {
    const config = await load({ token: "from-file" }, { ...noCluster, env: { ORCH_RUNNER_TOKEN: "" } });
    expect(config.token).toBe("from-file");
  });

  test("ORCH_RUNNER_TOKEN wins over an empty or invalid token in the file", async () => {
    for (const token of ["", null, 42]) {
      const config = await load({ token }, { ...noCluster, env: { ORCH_RUNNER_TOKEN: "from-env" } });
      expect(config.token).toBe("from-env");
    }
  });

  test("neither file nor env token is an error naming ORCH_RUNNER_TOKEN", async () => {
    await expect(load({ token: undefined }, noCluster)).rejects.toThrow('token is missing (set "token" or ORCH_RUNNER_TOKEN)');
  });
});

test("maxAssistants defaults to 2 and may be 0", async () => {
  expect((await load({})).maxAssistants).toBe(2);
  expect((await load({ maxAssistants: 0 })).maxAssistants).toBe(0);
  await expect(load({ maxAssistants: -1 })).rejects.toThrow("maxAssistants");
});

describe("loadConfig sandbox.resources", () => {
  const egress = { cpus: 0.25, memoryMb: 512 };
  const sandbox = { cpus: 1, memoryMb: 2048 };
  const manager = { cpus: 0.5, memoryMb: 1024 };
  const resources = async (block: unknown) => (await load({ sandbox: { resources: block } })).sandbox.resources;

  test("every field falls back on its own, for both providers", async () => {
    expect((await load({})).sandbox.resources).toEqual({ egress, sandbox, manager });
    expect(await resources({})).toEqual({ egress, sandbox, manager });
    const partial = { egress: {}, sandbox: { memory: "4Gi" }, manager: { cpu: 2 } };
    const expected = { egress, sandbox: { cpus: 1, memoryMb: 4096 }, manager: { cpus: 2, memoryMb: 1024 } };
    expect(await resources(partial)).toEqual(expected);
    expect((await load(kube({ resources: partial }))).sandbox.resources).toEqual(expected);
  });

  test("CPU and memory quantities", async () => {
    for (const [cpu, cpus] of [["250m", 0.25], ["1", 1], ["0.5", 0.5], ["1500m", 1.5], [0.1, 0.1], [2, 2], ["1.001", 1.001]] as const) {
      expect((await resources({ sandbox: { cpu } })).sandbox).toEqual({ cpus, memoryMb: 2048 });
    }
    for (const [memory, memoryMb] of [["512Mi", 512], ["2Gi", 2048], ["1.5Gi", 1536], ["1Ti", 1048576], ["2048Ki", 2], ["1G", 953], ["512M", 488]] as const) {
      expect((await resources({ sandbox: { memory } })).sandbox).toEqual({ cpus: 1, memoryMb });
    }
  });

  test("invalid, zero and negative values are refused, naming the path", async () => {
    for (const cpu of [0, "0", "0m", -1, "-250m", "", "1 ", "abc", "1cpu", "0.5m", "0.0001", "1e3", ".5", null, true]) {
      await expect(resources({ egress: { cpu } }), String(cpu)).rejects.toThrow("sandbox.resources.egress.cpu: ");
    }
    for (const memory of [0, 512, "0", "0Mi", "512", "-1Gi", "512m", "512MB", "2gi", "2 Gi", "1023Ki", "", null, `${"9".repeat(400)}Gi`]) {
      await expect(resources({ manager: { memory } }), String(memory)).rejects.toThrow("sandbox.resources.manager.memory: ");
    }
  });

  test("misspelled and Kubernetes-shaped blocks are refused instead of ignored", async () => {
    await expect(resources({ sandbox: { limits: { cpu: 1 } } })).rejects.toThrow('sandbox.resources.sandbox: Unrecognized key: "limits"');
    await expect(resources({ worker: { cpu: 1 } })).rejects.toThrow('sandbox.resources: Unrecognized key: "worker"');
  });
});

describe("loadConfig sandbox", () => {
  test("defaults to the docker provider", async () => {
    const config = await load({});
    expect(config.sandbox).toEqual({ provider: "docker", resources: DEFAULT_SANDBOX_RESOURCES });
  });

  test("kubernetes takes namespace, sandboxHost and node from the pod environment", async () => {
    const config = await load(kube());
    expect(config.sandbox).toEqual({
      provider: "kubernetes",
      resources: DEFAULT_SANDBOX_RESOURCES,
      kubernetes: {
        namespace: "orch",
        dataClaim: "orch-runner-data",
        sandboxHost: "10.1.2.3",
        nodeName: "node-a",
        imagePullSecrets: [],
        egressImage: EGRESS_IMAGE,
        sandboxImage: DEFAULT_SANDBOX_IMAGE,
        nodeSelector: {},
        tolerations: [],
      },
    });
  });

  test("a loopback hostBind is rejected for kubernetes", async () => {
    for (const hostBind of ["127.0.0.1", "127.1.2.3", "::1", "0:0:0:0:0:0:0:1", "localhost"]) {
      await expect(load({ ...kube(), hostBind })).rejects.toThrow("egress pods cannot reach a loopback bind; set hostBind to 0.0.0.0 or the pod IP");
    }
    // The default hostBind is loopback too.
    await expect(load({ sandbox: { provider: "kubernetes" } })).rejects.toThrow("loopback");
  });

  test("dockerRuntime is docker-only", async () => {
    await expect(load({ ...kube(), dockerRuntime: "runsc" })).rejects.toThrow("dockerRuntime applies to the docker provider only");
  });

  test("runnerId must be a label value for kubernetes", async () => {
    await expect(load({ ...kube(), runnerId: "runner 1" })).rejects.toThrow("runnerId must be a valid kubernetes label value");
    await expect(load({ ...kube(), runnerId: "r".repeat(64) })).rejects.toThrow("runnerId must be a valid kubernetes label value");
  });

  test("kubernetes drops allowedRoots and skillDirs outside dataDir", async () => {
    const dataDir = join(root, "pvc");
    const inside = join(dataDir, "projects");
    const outside = join(root, "elsewhere");
    mkdirSync(inside, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const config = await load({
      ...kube(),
      dataDir,
      allowedRoots: [inside, outside],
      skillDirs: [join(dataDir, "home", "skills"), join(root, "missing-skills")],
    });
    expect(config.allowedRoots).toEqual([inside]);
    expect(config.skillDirs).toEqual([join(dataDir, "home", "skills")]);

    // Docker keeps them.
    const docker = await load({ dataDir, allowedRoots: [inside, outside] });
    expect(docker.allowedRoots).toEqual([inside, outside]);
  });

  test("a dataDir child whose name starts with dots is not a parent escape", async () => {
    const dataDir = join(root, "dots-data");
    const dotdot = join(dataDir, "..repos");
    const dotSkills = join(dataDir, "..skills");
    mkdirSync(dotdot, { recursive: true });
    mkdirSync(dotSkills, { recursive: true });
    const config = await load({ ...kube(), dataDir, allowedRoots: [dotdot], skillDirs: [dotSkills] });
    expect(config.allowedRoots).toEqual([dotdot]);
    expect(config.skillDirs).toEqual([dotSkills]);
  });

  test("a sibling whose path starts with dataDir is outside it", async () => {
    const dataDir = join(root, "data");
    const sibling = join(root, "database");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    const config = await load({ ...kube(), dataDir, allowedRoots: [sibling], skillDirs: [sibling] });
    expect(config.allowedRoots).toEqual([]);
    expect(config.skillDirs).toEqual([]);
  });

  test("a real parent escape is outside dataDir", async () => {
    const dataDir = join(root, "escape-data");
    const outside = join(root, "escape-outside");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const config = await load({ ...kube(), dataDir, allowedRoots: [join(dataDir, "..", "escape-outside")] });
    expect(config.allowedRoots).toEqual([]);
  });
  test("a kubernetes block under the docker provider is ignored", async () => {
    const config = await load({ sandbox: { kubernetes: { namespace: "orch" } } });
    expect(config.sandbox).toEqual({ provider: "docker", resources: DEFAULT_SANDBOX_RESOURCES });
  });

  test("allowedRoots inside a runner-owned dir are dropped; dataDir, its parents and siblings stay", async () => {
    const dataDir = join(root, "owned-data");
    const projects = join(dataDir, "projects");
    const link = join(root, "owned-link");
    for (const dir of [projects, join(dataDir, "repos", "acme"), join(dataDir, "worktrees", "w1"), join(dataDir, "runs"), join(dataDir, "checkouts")]) {
      mkdirSync(dir, { recursive: true });
    }
    symlinkSync(join(dataDir, "repos", "acme"), link);
    const allowedRoots = [
      join(dataDir, "repos"),
      join(dataDir, "worktrees", "w1"),
      join(dataDir, "runs"),
      join(dataDir, "checkouts"),
      link,
      projects,
      dataDir,
      root,
    ];
    for (const config of [await load({ dataDir, allowedRoots }), await load({ ...kube(), dataDir, allowedRoots })]) {
      // Kubernetes also drops `root`, which is outside dataDir.
      expect(config.allowedRoots).toEqual(config.sandbox.provider === "docker" ? [projects, dataDir, root] : [projects, dataDir]);
    }
  });
});

describe("resolveKubernetesConfig", () => {
  const raw = {
    dataClaim: "orch-runner-data",
    imagePullSecrets: [],
    egressImage: EGRESS_IMAGE,
    sandboxImage: DEFAULT_SANDBOX_IMAGE,
    nodeSelector: {},
    tolerations: [],
  };

  test("explicit values win over the environment; no NODE_NAME means no pinning", () => {
    const resolved = resolveKubernetesConfig({ ...raw, namespace: "sandboxes", sandboxHost: "orch-runner-0.orch-runner" }, {
      env: { POD_IP: "10.1.2.3" },
      readNamespace: () => "orch",
    });
    expect(resolved.namespace).toBe("sandboxes");
    expect(resolved.sandboxHost).toBe("orch-runner-0.orch-runner");
    expect(resolved.nodeName).toBeUndefined();
  });

  test("a missing namespace or sandboxHost is an error", () => {
    expect(() => resolveKubernetesConfig(raw, { env: { POD_IP: "10.1.2.3" }, readNamespace: () => undefined })).toThrow("namespace is not set");
    expect(() => resolveKubernetesConfig(raw, noCluster)).toThrow("namespace is not set");
    expect(() => resolveKubernetesConfig({ ...raw, namespace: "orch" }, noCluster)).toThrow("sandboxHost is not set and POD_IP is empty");
  });

  test("sandboxHost must be an IP or a DNS name", () => {
    for (const sandboxHost of ["10.1.2.3", "fd00::3", "runner.orch.svc.cluster.local"]) {
      expect(resolveKubernetesConfig({ ...raw, namespace: "orch", sandboxHost }, noCluster).sandboxHost).toBe(sandboxHost);
    }
    for (const sandboxHost of ["runner orch", "http://runner", "runner;x", "-runner"]) {
      expect(() => resolveKubernetesConfig({ ...raw, namespace: "orch", sandboxHost }, noCluster)).toThrow("is neither an IP address nor a DNS name");
    }
  });
  test("sandboxHost rejects loopback, unspecified and localhost values", () => {
    for (const sandboxHost of [
      "localhost",
      "127.0.0.1",
      "127.23.45.67",
      "0.0.0.0",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::",
      "0:0:0:0:0:0:0:0",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0.0.0.0",
    ]) {
      expect(() => resolveKubernetesConfig({ ...raw, namespace: "orch", sandboxHost }, noCluster)).toThrow(
        sandboxHost === "localhost" ? "must not be localhost" : "is a loopback or unspecified address",
      );
    }
  });
});
