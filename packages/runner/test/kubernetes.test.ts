import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KubernetesSandboxConfig, RunnerConfig } from "../src/config";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import {
  EGRESS_GID,
  EGRESS_UID,
  type KubeClient,
  type KubeEnv,
  type KubeObject,
  KubectlClient,
  KubernetesSandboxProvider,
  type KubernetesProviderOptions,
  mountToSubPath,
  type NetworkPolicyManifest,
  type PodManifest,
  type PodStatusView,
  renderEgressObjects,
  renderNetworkPolicies,
  renderSandboxObjects,
  RUN_OBJECT_KINDS,
  type Spawn,
  type VolumeMount,
} from "../src/sandbox/kubernetes";
import { GUARD, GUARD_PROBE } from "../src/sandbox/files";
import type { CreateSandbox, Mount, SandboxProcess } from "../src/sandbox/types";

const RUN_ID = "01J0000000000000000000ABCD";
const R = RUN_ID.toLowerCase();
const CLUSTER_IP = "10.96.0.7";
const TOKEN = "gw-secret-token";
// Deterministic SHA-256 tags from sandbox/kubernetes.ts: runnerTag("runner-1"), runnerTag("runner-2").
const RUN_NAME = `orch-run-${R}-a28bbc96`;
const EGRESS_NAME = `orch-egress-${R}-a28bbc96`;
const HOME_SUBPATH = `runs/${RUN_ID}/home-runner-1`;
const RUN_LABELS = { "orch.runner": "runner-1", "orch.run": RUN_ID };
const roleSelector = (role: "sandbox" | "egress") => ({ ...RUN_LABELS, "orch.role": role });

let root: string;
let dataDir: string;
let workspace: string;
let outside: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "k8s-")));
  dataDir = join(root, "data");
  workspace = join(dataDir, "worktrees", "w1");
  outside = join(root, "outside");
  mkdirSync(join(workspace, ".git"), { recursive: true });
  mkdirSync(join(dataDir, "runs", RUN_ID, "sessions"), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(dataDir, "escape"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const k8s = (over: Partial<KubernetesSandboxConfig> = {}): KubernetesSandboxConfig => ({
  namespace: "orch",
  dataClaim: "orch-runner-data",
  sandboxHost: "10.1.2.3",
  imagePullSecrets: [],
  egressImage: "orch/egress:latest",
  sandboxImage: "orch/sandbox-omp:latest",
  nodeSelector: {},
  tolerations: [],
  ...over,
});

const kubeEnv = (over: Partial<KubernetesSandboxConfig> = {}, runnerId = "runner-1"): KubeEnv => ({
  runnerId,
  dataDir,
  ports: { mcp: 7802, gateway: 7804 },
  k8s: k8s(over),
  egressResources: { cpus: 0.1, memoryMb: 256 },
  uid: 1000,
  gid: 1001,
});

function runnerConfig(over: Partial<KubernetesSandboxConfig> = {}): RunnerConfig {
  return {
    serverUrl: "ws://127.0.0.1:1/runner/ws",
    token: "t",
    runnerId: "runner-1",
    labels: [],
    maxConcurrentJobs: 1,
    maxManagers: 1,
    allowedRoots: [dataDir],
    acceptUntrusted: false,
    dataDir,
    skillDirs: [],
    commandDirs: [],
    ports: { mcp: 7802, broker: 7803, gateway: 7804 },
    hostBind: "0.0.0.0",
    git: {},
    sandbox: {
      provider: "kubernetes",
      resources: { ...DEFAULT_SANDBOX_RESOURCES, egress: { cpus: 0.75, memoryMb: 768 } },
      kubernetes: k8s(over),
    },
  };
}

function spec(over: Partial<CreateSandbox> = {}): CreateSandbox & { logs: string[] } {
  const logs: string[] = [];
  return {
    runId: RUN_ID,
    image: "orch/sandbox-omp:latest",
    mounts: [],
    files: [{ path: "models.yml", content: "x" }],
    env: { ORCH_GATEWAY_TOKEN: TOKEN },
    network: { mode: "gateway_only", allow: [] },
    cpus: 1.5,
    memoryMb: 2048,
    log: (text) => logs.push(text),
    logs,
    ...over,
  };
}

function fakeProcess(stdout: string, code = 0): SandboxProcess {
  return {
    stdin: new WritableStream<Uint8Array>(),
    stdout: new Response(stdout).body!,
    stderr: new Response("").body!,
    exited: Promise.resolve(code),
    kill: () => {},
  };
}

const RUNNING: PodStatusView = { phase: "Running", conditions: [{ type: "Ready", status: "True" }] };

/** Records every call; pods are ready at once unless `status` says otherwise. */
class FakeKube implements KubeClient {
  calls: string[] = [];
  created: KubeObject[] = [];
  deletes: { kinds: readonly string[]; selector: string }[] = [];
  execs: { pod: string; container: string; argv: string[] }[] = [];
  logText = "";
  /** Answers to `GUARD_PROBE`; the last one repeats. */
  probes = [{ stdout: "guarded\n", code: 0 }];
  /** `/proc/1/cmdline` per readiness poll; the last one repeats. */
  cmdlines = ["tini\0-s\0--\0sleep\0infinity\0"];
  status: (pod: string) => PodStatusView = (pod) => ({
    ...RUNNING,
    containerStatuses: [{ name: pod.startsWith("orch-egress") ? "egress" : "sandbox", state: { running: {} } }],
  });

  async create(objects: KubeObject[]): Promise<KubeObject[]> {
    for (const o of objects) {
      this.calls.push(`create ${o.kind}/${o.metadata.name}`);
      this.created.push(o);
    }
    return objects.map((o) => (o.kind === "Service" ? { ...o, spec: Object.assign({}, o.spec, { clusterIP: CLUSTER_IP }) } : o));
  }
  async getPod(name: string): Promise<PodStatusView | null> {
    return this.created.some((o) => o.kind === "Pod" && o.metadata.name === name) ? this.status(name) : null;
  }
  async logs(): Promise<string> {
    return this.logText;
  }
  async deleteByLabel(kinds: readonly string[], selector: string): Promise<void> {
    this.calls.push(`delete ${selector}`);
    this.deletes.push({ kinds, selector });
  }
  exec(pod: string, container: string, argv: string[]): SandboxProcess {
    this.execs.push({ pod, container, argv });
    if (argv.at(-1) === GUARD) {
      const { stdout, code } = this.probes.length > 1 ? this.probes.shift()! : this.probes[0]!;
      return fakeProcess(stdout, code);
    }
    return fakeProcess(this.cmdlines[Math.min(this.execs.length, this.cmdlines.length) - 1]!);
  }
}

function provider(kube: FakeKube, over: Partial<KubernetesSandboxConfig> = {}, opts: KubernetesProviderOptions = {}, runnerId = "runner-1") {
  return new KubernetesSandboxProvider({ ...runnerConfig(over), runnerId }, kube, { uid: 1000, gid: 1001, pollMs: 1, readyTimeoutMs: 2000, ...opts });
}

const KIND_RESOURCE: Record<string, string> = {
  Pod: "pod",
  Service: "service",
  Secret: "secret",
  NetworkPolicy: "networkpolicy.networking.k8s.io",
};

describe("kubernetes manifests", () => {
  const sandboxPod = (over: Partial<KubernetesSandboxConfig> = {}, mounts: VolumeMount[] = []) =>
    renderSandboxObjects(spec(), kubeEnv(over), { proxyHost: CLUSTER_IP, mounts }).pod;

  test("both pods run under the restricted profile without a service-account token", () => {
    const egress = renderEgressObjects(spec(), kubeEnv()).pod;
    const sandbox = sandboxPod();
    for (const [pod, uid, gid] of [
      [egress, EGRESS_UID, EGRESS_GID],
      [sandbox, 1000, 1001],
    ] as const) {
      expect(pod.spec.securityContext).toEqual({ runAsNonRoot: true, runAsUser: uid, runAsGroup: gid, seccompProfile: { type: "RuntimeDefault" } });
      expect(pod.spec.containers[0]!.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
      expect(pod.spec.automountServiceAccountToken).toBe(false);
      expect(pod.spec.enableServiceLinks).toBe(false);
      expect(pod.spec.restartPolicy).toBe("Never");
      expect(pod.spec.terminationGracePeriodSeconds).toBe(1);
      expect(JSON.stringify(pod)).not.toContain("fsGroup");
    }
  });

  test("sandbox resources are requests = limits from cpus/memoryMb", () => {
    const resources = { cpu: "1.5", memory: "2048Mi" };
    const { containers, initContainers } = sandboxPod().spec;
    for (const c of [...containers, ...initContainers!]) expect(c.resources).toEqual({ requests: resources, limits: resources });
  });

  test("egress resources are requests = limits from the runner config, whatever the run asks for", async () => {
    const resources = { cpu: "0.1", memory: "256Mi" };
    expect(renderEgressObjects(spec(), kubeEnv()).pod.spec.containers[0]!.resources).toEqual({ requests: resources, limits: resources });

    const kube = new FakeKube();
    await provider(kube).create(spec());
    const pod = kube.created.find((o) => o.kind === "Pod" && o.metadata.name === EGRESS_NAME) as PodManifest;
    expect(pod.spec.containers[0]!.resources).toEqual({ requests: { cpu: "0.75", memory: "768Mi" }, limits: { cpu: "0.75", memory: "768Mi" } });
  });

  test("the sandbox keeps the image entrypoint, proxies through the Service IP, and reads its env from the Secret", () => {
    const { secret, pod } = renderSandboxObjects(spec(), kubeEnv(), { proxyHost: CLUSTER_IP, mounts: [] });
    const c = pod.spec.containers[0]!;
    expect(c.args).toEqual(["sleep", "infinity"]);
    expect("command" in c).toBe(false);
    const env = Object.fromEntries(c.env!.map((e) => [e.name, e.value]));
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) expect(env[k]).toBe(`http://${CLUSTER_IP}:3128`);
    expect(env.NO_PROXY).toBe("");
    expect(env.no_proxy).toBe("");
    expect(env.HOME).toBe("/home/agent");
    expect(c.envFrom).toEqual([{ secretRef: { name: secret.metadata.name } }]);
    expect(secret.stringData).toEqual({ ORCH_GATEWAY_TOKEN: TOKEN });
    expect(secret.immutable).toBe(true);
    expect(JSON.stringify(pod)).not.toContain(TOKEN);
  });

  test("an IPv6 Service IP is bracketed in the proxy URL", () => {
    const { pod } = renderSandboxObjects(spec(), kubeEnv(), { proxyHost: "fd00::7", mounts: [] });
    expect(pod.spec.containers[0]!.env!.find((e) => e.name === "HTTP_PROXY")!.value).toBe("http://[fd00::7]:3128");
  });

  test("the sandbox mounts its home and config dirs from the data claim, then the given mounts", () => {
    const pod = sandboxPod({}, [{ name: "data", mountPath: "/work", subPath: "worktrees/w1" }]);
    expect(pod.spec.containers[0]!.volumeMounts).toEqual([
      { name: "data", mountPath: "/home/agent", subPath: HOME_SUBPATH },
      { name: "tmp", mountPath: "/tmp" },
      { name: "data", mountPath: "/orch/config", subPath: `runs/${RUN_ID}/config`, readOnly: true },
      { name: "data", mountPath: "/work", subPath: "worktrees/w1" },
    ]);
    expect(pod.spec.volumes).toContainEqual({ name: "data", persistentVolumeClaim: { claimName: "orch-runner-data" } });
    expect(pod.spec.volumes).toContainEqual({ name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "2Gi" } });
    // The empty PVC home is seeded from the image, like docker's named volume copies /home/agent.
    const init = pod.spec.initContainers!.find((c) => c.name === "init-home")!;
    expect(init.image).toBe(pod.spec.containers[0]!.image);
    expect(init.command).toEqual(["sh", "-c", "cp -R /home/agent/. /mnt/orch-home/"]);
    expect(init.volumeMounts).toEqual([{ name: "data", mountPath: "/mnt/orch-home", subPath: HOME_SUBPATH }]);
    expect(init.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
  });

  test("every object carries the runner, run and role labels", () => {
    const objects: KubeObject[] = [
      ...renderNetworkPolicies(spec(), kubeEnv(), ["10.1.2.3"]),
      ...Object.values(renderEgressObjects(spec(), kubeEnv())),
      ...Object.values(renderSandboxObjects(spec(), kubeEnv(), { proxyHost: CLUSTER_IP, mounts: [] })),
    ];
    for (const o of objects) {
      expect(o.metadata.labels).toMatchObject({ "orch.runner": "runner-1", "orch.run": RUN_ID, "app.kubernetes.io/managed-by": "orch-runner" });
      const role = o.metadata.name.startsWith("orch-egress-") ? "egress" : "sandbox";
      expect(o.metadata.labels["orch.role"]).toBe(role);
      expect(o.metadata.name).toBe(role === "egress" ? EGRESS_NAME : RUN_NAME);
    }
  });

  test("the sandbox pod is pinned to the runner's node only when nodeName is known", () => {
    expect(sandboxPod({ nodeName: "node-a" }).spec.affinity).toEqual({
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: ["node-a"] }] }],
        },
      },
    });
    expect(sandboxPod().spec.affinity).toBeUndefined();
    expect(renderEgressObjects(spec(), kubeEnv({ nodeName: "node-a" })).pod.spec.affinity).toBeUndefined();
  });

  test("runtimeClassName applies to the sandbox only; placement settings to both pods", () => {
    const over = {
      runtimeClassName: "gvisor",
      nodeSelector: { pool: "sandbox" },
      tolerations: [{ key: "sandbox", operator: "Exists" as const, effect: "NoSchedule" as const }],
      imagePullSecrets: ["regcred"],
    };
    const sandbox = sandboxPod(over);
    const egress = renderEgressObjects(spec(), kubeEnv(over)).pod;
    expect(sandbox.spec.runtimeClassName).toBe("gvisor");
    expect(egress.spec.runtimeClassName).toBeUndefined();
    for (const pod of [sandbox, egress]) {
      expect(pod.spec.nodeSelector).toEqual({ pool: "sandbox" });
      expect(pod.spec.tolerations).toEqual(over.tolerations);
      expect(pod.spec.imagePullSecrets).toEqual([{ name: "regcred" }]);
    }
  });

  test("squid.conf is a Secret mounted read-only at /etc/squid/orch.conf, naming the runner by IP", () => {
    const { secret, pod, service } = renderEgressObjects(spec(), kubeEnv());
    expect(secret.stringData["orch.conf"]).toContain("acl orch_host dst 10.1.2.3\n");
    expect(pod.spec.containers[0]!.volumeMounts).toEqual([{ name: "conf", mountPath: "/etc/squid/orch.conf", subPath: "orch.conf", readOnly: true }]);
    expect(pod.spec.volumes).toEqual([{ name: "conf", secret: { secretName: EGRESS_NAME, defaultMode: 0o444 } }]);
    expect(service.spec.selector).toEqual(roleSelector("egress"));
  });
});

describe("kubernetes network policies", () => {
  const policies = (network: CreateSandbox["network"], ips = ["10.1.2.3"]) => {
    const [sandbox, egress] = renderNetworkPolicies(spec({ network }), kubeEnv(), ips) as [NetworkPolicyManifest, NetworkPolicyManifest];
    return { sandbox, egress };
  };

  test("the sandbox reaches only its egress pod's proxy port and accepts nothing", () => {
    const { sandbox } = policies({ mode: "open", allow: [] });
    expect(sandbox.spec.podSelector).toEqual({ matchLabels: roleSelector("sandbox") });
    expect(sandbox.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(sandbox.spec.ingress).toEqual([]);
    expect(sandbox.spec.egress).toEqual([
      { to: [{ podSelector: { matchLabels: roleSelector("egress") } }], ports: [{ protocol: "TCP", port: 3128 }] },
    ]);
  });

  test("gateway_only: the egress pod reaches the runner ports and DNS, nothing else", () => {
    const { egress } = policies({ mode: "gateway_only", allow: [] });
    expect(egress.spec.ingress).toEqual([
      { from: [{ podSelector: { matchLabels: roleSelector("sandbox") } }], ports: [{ protocol: "TCP", port: 3128 }] },
    ]);
    expect(egress.spec.egress).toEqual([
      { to: [{ ipBlock: { cidr: "10.1.2.3/32" } }], ports: [{ protocol: "TCP", port: 7802 }, { protocol: "TCP", port: 7804 }] },
      { ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
    ]);
  });

  test("runnerPodLabels add the runner pod as a peer next to its ipBlocks (CNIs whose ipBlocks skip pod IPs)", () => {
    const runnerPodLabels = { "app.kubernetes.io/component": "runner", "agent-orchestrator/runner": "k8s" };
    const [, egress] = renderNetworkPolicies(spec({ network: { mode: "gateway_only", allow: [] } }), kubeEnv({ runnerPodLabels }), ["10.1.2.3"]) as [
      NetworkPolicyManifest,
      NetworkPolicyManifest,
    ];
    expect(egress.spec.egress[0]).toEqual({
      to: [{ ipBlock: { cidr: "10.1.2.3/32" } }, { podSelector: { matchLabels: runnerPodLabels } }],
      ports: [{ protocol: "TCP", port: 7802 }, { protocol: "TCP", port: 7804 }],
    });
  });

  test("allowlist and open add web ports anywhere except link-local", () => {
    const web: NetworkPolicyManifest["spec"]["egress"][number] = {
      to: [
        { ipBlock: { cidr: "0.0.0.0/0", except: ["169.254.0.0/16"] } },
        { ipBlock: { cidr: "::/0", except: ["fe80::/10"] } },
      ],
      ports: [{ protocol: "TCP", port: 80 }, { protocol: "TCP", port: 443 }],
    };
    expect(policies({ mode: "allowlist", allow: ["example.com"] }).egress.spec.egress[2]).toEqual(web);
    expect(policies({ mode: "open", allow: [] }).egress.spec.egress[2]).toEqual(web);
    expect(policies({ mode: "allowlist", allow: [] }).egress.spec.egress).toHaveLength(2);
  });

  test("each runner address gets a host-sized ipBlock", () => {
    const { egress } = policies({ mode: "gateway_only", allow: [] }, ["10.1.2.3", "fd00::3"]);
    expect(egress.spec.egress[0]!.to).toEqual([{ ipBlock: { cidr: "10.1.2.3/32" } }, { ipBlock: { cidr: "fd00::3/128" } }]);
  });

  test("a named sandboxHost is resolved at create time", async () => {
    const kube = new FakeKube();
    const looked: string[] = [];
    const p = provider(kube, { sandboxHost: "orch-runner-0.orch-runner" }, {
      lookup: async (host) => {
        looked.push(host);
        return ["10.4.0.9", "10.4.0.9"];
      },
    });
    await p.create(spec());
    expect(looked).toEqual(["orch-runner-0.orch-runner"]);
    const egress = kube.created.find((o): o is NetworkPolicyManifest => o.kind === "NetworkPolicy" && o.metadata.name === EGRESS_NAME)!;
    expect(egress.spec.egress[0]!.to).toEqual([{ ipBlock: { cidr: "10.4.0.9/32" } }]);
    const squid = kube.created.find((o) => o.kind === "Secret" && o.metadata.name === EGRESS_NAME)!;
    expect(JSON.stringify(squid)).toContain("acl orch_host dstdomain orch-runner-0.orch-runner");
  });
  test("the same run on another runner gets different object names, selectors and home", () => {
    const other = kubeEnv({}, "runner-2");
    const mine = [
      ...renderNetworkPolicies(spec(), kubeEnv(), ["10.1.2.3"]),
      ...Object.values(renderEgressObjects(spec(), kubeEnv())),
      ...Object.values(renderSandboxObjects(spec(), kubeEnv(), { proxyHost: CLUSTER_IP, mounts: [] })),
    ];
    const theirs = [
      ...renderNetworkPolicies(spec(), other, ["10.1.2.3"]),
      ...Object.values(renderEgressObjects(spec(), other)),
      ...Object.values(renderSandboxObjects(spec(), other, { proxyHost: CLUSTER_IP, mounts: [] })),
    ];
    const names = (objects: KubeObject[]) => objects.map((o) => o.metadata.name);
    expect(names(mine)).toEqual([RUN_NAME, EGRESS_NAME, EGRESS_NAME, EGRESS_NAME, EGRESS_NAME, RUN_NAME, RUN_NAME]);
    expect(names(theirs)).toEqual([
      `orch-run-${R}-5ead5649`,
      `orch-egress-${R}-5ead5649`,
      `orch-egress-${R}-5ead5649`,
      `orch-egress-${R}-5ead5649`,
      `orch-egress-${R}-5ead5649`,
      `orch-run-${R}-5ead5649`,
      `orch-run-${R}-5ead5649`,
    ]);
    expect(names(mine)).not.toEqual(names(theirs));
    for (const o of theirs) expect(o.metadata.labels["orch.runner"]).toBe("runner-2");
    const myPolicy = mine[0] as NetworkPolicyManifest;
    const theirPolicy = theirs[0] as NetworkPolicyManifest;
    expect(myPolicy.spec.podSelector).toEqual({ matchLabels: roleSelector("sandbox") });
    expect(theirPolicy.spec.podSelector).toEqual({ matchLabels: { ...roleSelector("sandbox"), "orch.runner": "runner-2" } });
    expect(myPolicy.spec.egress[0]).not.toEqual(theirPolicy.spec.egress[0]);
    const myPod = mine.at(-1) as PodManifest;
    const theirPod = theirs.at(-1) as PodManifest;
    expect(myPod.spec.containers[0]!.volumeMounts[0]!.subPath).toBe(HOME_SUBPATH);
    expect(theirPod.spec.containers[0]!.volumeMounts[0]!.subPath).toBe(`runs/${RUN_ID}/home-runner-2`);
  });

  test("a named sandboxHost resolving to loopback or unspecified addresses is rejected", async () => {
    for (const address of [
      "127.0.0.1",
      "127.23.45.67",
      "::1",
      "0:0:0:0:0:0:0:1",
      "0.0.0.0",
      "::",
      "0:0:0:0:0:0:0:0",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0.0.0.0",
    ]) {
      const kube = new FakeKube();
      const p = provider(kube, { sandboxHost: "runner.invalid" }, { lookup: async () => [address] });
      // Simulate a previous attempt's home to prove the catch path cleans up this runner's home.
      mkdirSync(join(dataDir, HOME_SUBPATH), { recursive: true });
      writeFileSync(join(dataDir, HOME_SUBPATH, "stale"), "x");
      await expect(p.create(spec())).rejects.toThrow(`sandboxHost runner.invalid resolves to unusable address(es) ${address}`);
      expect(kube.created).toEqual([]);
      expect(existsSync(join(dataDir, HOME_SUBPATH))).toBe(false);
    }
  });
});

describe("kubernetes mounts", () => {
  const env = () => ({ dataDir, k8s: k8s() });

  test("a source under dataDir becomes a subPath of the data claim", async () => {
    const m: Mount = { hostPath: workspace, containerPath: workspace, readonly: true };
    expect(await mountToSubPath(m, env(), () => {})).toEqual({ name: "data", mountPath: workspace, subPath: "worktrees/w1", readOnly: true });
  });

  test("a source whose name starts with dots stays under dataDir", async () => {
    const dotdot = join(dataDir, "..repos");
    mkdirSync(dotdot, { recursive: true });
    const m: Mount = { hostPath: dotdot, containerPath: "/work", readonly: true };
    expect(await mountToSubPath(m, env(), () => {})).toEqual({ name: "data", mountPath: "/work", subPath: "..repos", readOnly: true });
  });

  test("an optional source outside dataDir is skipped with a run-log line", async () => {
    const logs: string[] = [];
    const m: Mount = { hostPath: outside, containerPath: "/orch/omp-user/skills", readonly: true, optional: true };
    expect(await mountToSubPath(m, env(), (t) => logs.push(t))).toBeNull();
    expect(logs).toEqual([
      `Skipping /orch/omp-user/skills: ${outside} is outside the runner dataDir ${dataDir}; put HOME under dataDir to provide it`,
    ]);
  });

  test("a required source outside dataDir fails", async () => {
    const m: Mount = { hostPath: join(dataDir, "..", "outside"), containerPath: outside, readonly: false };
    await expect(mountToSubPath(m, env(), () => {})).rejects.toThrow(
      `Mount source ${outside} is outside the runner dataDir ${dataDir}: the kubernetes provider mounts only from the data PVC (orch-runner-data); put allowedRoots and skillDirs under dataDir`,
    );
  });

  test("a runner-owned dir symlinked off the claim fails, saying it must be a real directory on the PVC", async () => {
    const offClaim = join(outside, "checkouts");
    mkdirSync(join(offClaim, RUN_ID), { recursive: true });
    symlinkSync(offClaim, join(dataDir, "checkouts"));
    const source = join(dataDir, "checkouts", RUN_ID);
    const m: Mount = { hostPath: source, containerPath: source, readonly: true };
    await expect(mountToSubPath(m, env(), () => {})).rejects.toThrow(
      `Mount source ${source} resolves to ${join(offClaim, RUN_ID)}, outside the runner dataDir ${dataDir}: the kubernetes provider ` +
        "mounts only from the data PVC (orch-runner-data), so repos, worktrees, runs, checkouts under dataDir must be real directories on it, not symlinks",
    );
    // Any other symlink under dataDir that escapes it fails the same way.
    await expect(mountToSubPath({ hostPath: join(dataDir, "escape"), containerPath: "/x", readonly: true }, env(), () => {})).rejects.toThrow(
      `resolves to ${outside}, outside the runner dataDir`,
    );
  });

  test("create mounts in depth order and fails a run with a required outside mount before creating anything", async () => {
    const kube = new FakeKube();
    const s = spec({
      mounts: [
        { hostPath: join(workspace, ".git"), containerPath: join(workspace, ".git"), readonly: true },
        { hostPath: workspace, containerPath: workspace, readonly: false },
        { hostPath: outside, containerPath: "/orch/omp-user/agents", readonly: true, optional: true },
      ],
    });
    await provider(kube).create(s);
    const home = join(dataDir, HOME_SUBPATH);
    // The runner creates the home subPath before the pod starts (kubelet would make it root-owned).
    expect(statSync(home).isDirectory()).toBe(true);
    expect(s.logs).toHaveLength(1);
    writeFileSync(join(home, "stale"), "x");
    await provider(kube).create(s);
    // A retry starts with a fresh $HOME, like docker's new per-sandbox volume.
    expect(existsSync(join(home, "stale"))).toBe(false);
    const pod = kube.created.find((o): o is PodManifest => o.kind === "Pod" && o.metadata.name === RUN_NAME)!;
    expect(pod.spec.containers[0]!.volumeMounts.slice(3)).toEqual([
      { name: "data", mountPath: workspace, subPath: "worktrees/w1" },
      { name: "data", mountPath: join(workspace, ".git"), subPath: "worktrees/w1/.git", readOnly: true },
    ]);
    expect(readFileSync(join(dataDir, "runs", RUN_ID, "config", "models.yml"), "utf8")).toBe("x");

    const failing = new FakeKube();
    const bad = spec({ mounts: [{ hostPath: outside, containerPath: outside, readonly: false }] });
    await expect(provider(failing).create(bad)).rejects.toThrow("is outside the runner dataDir");
    expect(failing.created).toEqual([]);
    expect(failing.deletes).toHaveLength(1);
  });
});

describe("KubernetesSandboxProvider", () => {
  test("creates policies before any pod, then the egress, then the sandbox", async () => {
    const kube = new FakeKube();
    await provider(kube).create(spec());
    expect(kube.calls).toEqual([
      `create NetworkPolicy/${RUN_NAME}`,
      `create NetworkPolicy/${EGRESS_NAME}`,
      `create Secret/${EGRESS_NAME}`,
      `create Pod/${EGRESS_NAME}`,
      `create Service/${EGRESS_NAME}`,
      `create Secret/${RUN_NAME}`,
      `create Pod/${RUN_NAME}`,
    ]);
    // Readiness: PID 1 checked through the cd wrapper.
    expect(kube.execs[0]!.argv.slice(3)).toEqual(["orch-exec", "/", "cat", "/proc/1/cmdline"]);
    // A fresh home is seeded from the image by an init container.
    const init = kube.created.find((o): o is PodManifest => o.kind === "Pod" && o.metadata.name === RUN_NAME)!.spec.initContainers![0]!;
    expect(init.image).toBe("orch/sandbox-omp:latest");
  });

  test.each([
    ["tini", "tini\0-s\0--\0sleep\0infinity\0"],
    ["plain sleep (image without tini)", "sleep\0infinity\0"],
  ])("is ready once the entrypoint has exec'd %s", async (_name, cmdline) => {
    const kube = new FakeKube();
    kube.cmdlines = ["/bin/sh\0/usr/local/bin/orch-entry\0sleep\0infinity\0", cmdline];
    await provider(kube).create(spec());
    expect(kube.execs.map((e) => e.argv.at(-1))).toEqual(["/proc/1/cmdline", "/proc/1/cmdline", GUARD]);
    expect(kube.deletes).toEqual([]);
  });

  test("the runner's sandboxImage replaces only the default image, in both containers", () => {
    const env = kubeEnv({ sandboxImage: "registry.test/team/sandbox:v1" });
    const images = (image: string) => {
      const { pod } = renderSandboxObjects(spec({ image }), env, { proxyHost: CLUSTER_IP, mounts: [] });
      return [...pod.spec.initContainers!, ...pod.spec.containers].map((c) => c.image);
    };
    expect(images("orch/sandbox-omp:latest")).toEqual(["registry.test/team/sandbox:v1", "registry.test/team/sandbox:v1"]);
    expect(images("custom/image:2")).toEqual(["custom/image:2", "custom/image:2"]);
  });

  test("a failed home-seeding init container fails the run with its logs", async () => {
    const kube = new FakeKube();
    kube.logText = "cp: cannot create directory '/mnt/orch-home': Permission denied";
    kube.status = (pod) => ({
      ...RUNNING,
      initContainerStatuses: pod.startsWith("orch-run")
        ? [{ name: "init-home", state: { terminated: { exitCode: 1, reason: "Error" } } }]
        : [],
      containerStatuses: [{ name: pod.startsWith("orch-egress") ? "egress" : "sandbox", state: { running: {} } }],
    });
    const err = await provider(kube).create(spec()).catch((e: Error) => e);
    expect(String(err)).toContain(`sandbox ${RUN_NAME} init exited with code 1 before it was ready`);
    expect(String(err)).toContain("Permission denied");
  });

  test("an image pull failure fails fast with the reason and message, and cleans up", async () => {
    const kube = new FakeKube();
    kube.status = (pod) =>
      pod.startsWith("orch-run")
        ? {
            phase: "Pending",
            containerStatuses: [{ name: "sandbox", state: { waiting: { reason: "ImagePullBackOff", message: 'Back-off pulling image "nope"' } } }],
          }
        : { ...RUNNING, containerStatuses: [{ name: "egress", state: { running: {} } }] };
    await expect(provider(kube, {}, { readyTimeoutMs: 60_000 }).create(spec())).rejects.toThrow(
      `sandbox ${RUN_NAME} cannot start: ImagePullBackOff: Back-off pulling image "nope"`,
    );
    expect(kube.deletes).toEqual([{ kinds: RUN_OBJECT_KINDS, selector: `orch.runner=runner-1,orch.run=${RUN_ID}` }]);
  });

  test("a sandbox that exits reports its exit code, logs and the $HOME hint", async () => {
    const kube = new FakeKube();
    kube.logText = "orch-entry: /home/agent is not writable\n";
    kube.status = (pod) =>
      pod.startsWith("orch-run")
        ? { phase: "Failed", containerStatuses: [{ name: "sandbox", state: { terminated: { exitCode: 1 } } }] }
        : { ...RUNNING, containerStatuses: [{ name: "egress", state: { running: {} } }] };
    const err = await provider(kube).create(spec()).catch((e: Error) => e);
    expect(String(err)).toContain(`sandbox ${RUN_NAME} exited with code 1 before it was ready: orch-entry: /home/agent is not writable`);
    expect(String(err)).toContain("If $HOME was not writable");
  });

  test("a pod stuck Pending times out with the scheduler's message", async () => {
    const kube = new FakeKube();
    kube.status = () => ({ phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", message: "0/3 nodes are available" }] });
    await expect(provider(kube, {}, { readyTimeoutMs: 20 }).create(spec())).rejects.toThrow(
      `Timed out waiting for egress proxy ${EGRESS_NAME}: pod still Pending (0/3 nodes are available)`,
    );
  });

  test("every created kind is deleted by destroy and reap", async () => {
    const kube = new FakeKube();
    const sandbox = await provider(kube, {}, {}).create(spec({ network: { mode: "open", allow: [] } }));
    for (const o of kube.created) expect(RUN_OBJECT_KINDS).toContain(KIND_RESOURCE[o.kind] as (typeof RUN_OBJECT_KINDS)[number]);
    await Promise.all([sandbox.destroy(), sandbox.destroy()]);
    await sandbox.destroy();
    expect(kube.deletes).toEqual([{ kinds: RUN_OBJECT_KINDS, selector: `orch.runner=runner-1,orch.run=${RUN_ID}` }]);
    await provider(kube).reap();
    expect(kube.deletes[1]).toEqual({ kinds: RUN_OBJECT_KINDS, selector: "orch.runner=runner-1" });
  });

  test("exec runs argv through the guard and the cd wrapper in the sandbox container", async () => {
    const kube = new FakeKube();
    const sandbox = await provider(kube).create(spec());
    sandbox.exec(["omp", "acp"], "/work dir");
    expect(kube.execs.at(-1)).toEqual({
      pod: RUN_NAME,
      container: "sandbox",
      argv: [GUARD, "/bin/sh", "-c", 'cd -- "$1" || exit 126; shift; exec "$@"', "orch-exec", "/work dir", "omp", "acp"],
    });
  });

  test("the cd wrapper's shell is /bin/sh by absolute path: the guard resolves a bare name on the agent's PATH", async () => {
    const kube = new FakeKube();
    const sandbox = await provider(kube).create(spec());
    sandbox.exec(["ls"], "/");
    // A bare `sh` would be execvp'd on the image PATH, which starts in the agent-writable `~/.local/bin`.
    const [guard, shell, flag, script] = kube.execs.at(-1)!.argv;
    expect({ guard, shell, flag, script }).toEqual({ guard: GUARD, shell: "/bin/sh", flag: "-c", script: expect.stringContaining("exec \"$@\"") });
  });

  test("an image without the guard is probed once, runs unguarded and says so in the run log", async () => {
    const kube = new FakeKube();
    kube.probes = [{ stdout: "missing\n", code: 0 }];
    const s = spec();
    const sandbox = await provider(kube).create(s);
    for (const cmd of ["a", "b"]) sandbox.exec([cmd], "/w");
    expect(kube.execs.map((e) => e.argv.slice(3))).toEqual([
      ["orch-exec", "/", "cat", "/proc/1/cmdline"],
      ["orch-exec", "/", ...GUARD_PROBE],
      ["orch-exec", "/w", "a"],
      ["orch-exec", "/w", "b"],
    ]);
    expect(s.logs).toHaveLength(1);
    expect(s.logs[0]).toContain("forbidden syscalls are not blocked");
  });

  test("a guard that cannot install its filter fails the run and cleans up", async () => {
    const kube = new FakeKube();
    kube.probes = [{ stdout: "", code: 125 }, { stdout: "guarded\n", code: 0 }];
    const s = spec();
    await expect(provider(kube).create(s)).rejects.toThrow("syscall guard does not work (exit code 125");
    expect(kube.execs.filter((e) => e.argv.at(-1) === GUARD)).toHaveLength(1);
    expect(s.logs).toEqual([]);
    expect(kube.deletes).toHaveLength(1);
  });

  test("a guard probe that fails in between is retried", async () => {
    const kube = new FakeKube();
    kube.probes = [{ stdout: "", code: 1 }, { stdout: "guarded\n", code: 0 }];
    const s = spec();
    const sandbox = await provider(kube, {}, { guardProbe: { intervalMs: 1 } }).create(s);
    sandbox.exec(["a"], "/w");
    expect(kube.execs.at(-1)!.argv[0]).toBe(GUARD);
    expect(kube.execs.filter((e) => e.argv.at(-1) === GUARD)).toHaveLength(2);
    expect({ logs: s.logs, deletes: kube.deletes }).toEqual({ logs: [], deletes: [] });
  });

  test("a guard probe that keeps failing fails the run, never runs unguarded", async () => {
    const kube = new FakeKube();
    kube.probes = [{ stdout: "", code: 1 }];
    const s = spec();
    await expect(provider(kube, {}, { guardProbe: { totalMs: 1000, intervalMs: 50 } }).create(s)).rejects.toThrow("Could not check the sandbox for its syscall guard (exit code 1");
    expect(kube.execs.filter((e) => e.argv.at(-1) === GUARD).length).toBeGreaterThan(1);
    expect(s.logs).toEqual([]);
    expect(kube.deletes).toHaveLength(1);
  });

  test("refuses to run sandboxes as root", () => {
    expect(() => new KubernetesSandboxProvider(runnerConfig(), new FakeKube(), { uid: 0 })).toThrow("non-root");
  });
  test("a retry on another runner cannot delete or reuse the first runner's home", async () => {
    const kube = new FakeKube();
    const firstHome = join(dataDir, HOME_SUBPATH);
    const secondHome = join(dataDir, "runs", RUN_ID, "home-runner-2");
    const first = await provider(kube).create(spec());
    writeFileSync(join(firstHome, "keep"), "first");

    const second = await provider(kube, {}, {}, "runner-2").create(spec());
    expect(readFileSync(join(firstHome, "keep"), "utf8")).toBe("first");
    expect(statSync(secondHome).isDirectory()).toBe(true);

    await second.destroy();
    expect(existsSync(secondHome)).toBe(false);
    expect(readFileSync(join(firstHome, "keep"), "utf8")).toBe("first");
    await first.destroy();
    expect(existsSync(firstHome)).toBe(false);
  });

  test("reap removes only this runner's home and keeps shared run state and other runners' homes", async () => {
    const kube = new FakeKube();
    const firstHome = join(dataDir, HOME_SUBPATH);
    const secondHome = join(dataDir, "runs", RUN_ID, "home-runner-2");
    mkdirSync(firstHome, { recursive: true });
    mkdirSync(secondHome, { recursive: true });
    writeFileSync(join(firstHome, "stale"), "x");
    writeFileSync(join(secondHome, "live"), "y");
    const sessions = join(dataDir, "runs", RUN_ID, "sessions");
    writeFileSync(join(sessions, "keep"), "z");

    await provider(kube).reap();

    expect(existsSync(firstHome)).toBe(false);
    expect(readFileSync(join(secondHome, "live"), "utf8")).toBe("y");
    expect(readFileSync(join(sessions, "keep"), "utf8")).toBe("z");
    expect(kube.deletes).toEqual([{ kinds: RUN_OBJECT_KINDS, selector: "orch.runner=runner-1" }]);
  });
});

describe("KubectlClient", () => {
  /** Spawn stub: records argv and stdin, answers with `reply(argv)`. */
  function stubSpawn(reply: (argv: string[]) => string = () => "") {
    const calls: { argv: string[]; stdin: string }[] = [];
    const spawn: Spawn = (argv) => {
      const call = { argv, stdin: "" };
      calls.push(call);
      return {
        stdin: {
          write: (chunk) => {
            call.stdin += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          },
          flush: () => {},
          end: () => {},
        },
        stdout: new Response(reply(argv)).body!,
        stderr: new Response("").body!,
        exited: Promise.resolve(0),
        kill: () => {},
      };
    };
    return { spawn, calls };
  }

  test("exec keeps the cwd and argv positional", () => {
    const { spawn, calls } = stubSpawn();
    const kube = new KubectlClient("orch", spawn);
    kube.exec("orch-run-x", "sandbox", ["sh", "-c", "script", "orch-exec", "/a b", "ls", "-la"]);
    expect(calls[0]!.argv).toEqual(["kubectl", "exec", "-i", "-n", "orch", "orch-run-x", "-c", "sandbox", "--", "sh", "-c", "script", "orch-exec", "/a b", "ls", "-la"]);
  });

  test("exec passes 2 MiB of every byte value, CR, LF and NUL through stdin and stdout unchanged", async () => {
    const argvs: string[][] = [];
    // Stands in for the pod: runs what kubectl would run remotely (the argv after `--`) locally.
    const spawn: Spawn = (argv) => {
      argvs.push(argv);
      return Bun.spawn(argv.slice(argv.indexOf("--") + 1), { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    };
    const kube = new FakeKube();
    kube.probes = [{ stdout: "missing\n", code: 0 }]; // the guard is not installed where this runs
    const sandbox = await provider(kube).create(spec());
    const client = new KubectlClient("orch", spawn);
    kube.exec = (pod, container, argv) => client.exec(pod, container, argv);

    const payload = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 256;
    // Line-ending and terminator runs a tty or text decoding would rewrite.
    payload.set([0x0d, 0x0a, 0x00, 0x0d, 0x0d, 0x0a, 0x0a, 0x00, 0x00, 0x0d], 4096 + 7);
    const proc = sandbox.exec(["cat"], root);
    const write = async () => {
      const writer = proc.stdin.getWriter();
      for (let off = 0; off < payload.length; off += 64 * 1024) await writer.write(payload.subarray(off, off + 64 * 1024));
      await writer.close();
    };
    const [out, err, code] = await Promise.all([new Response(proc.stdout).bytes(), new Response(proc.stderr).text(), proc.exited, write()]);

    expect(argvs).toEqual([["kubectl", "exec", "-i", "-n", "orch", RUN_NAME, "-c", "sandbox", "--", "/bin/sh", "-c", 'cd -- "$1" || exit 126; shift; exec "$@"', "orch-exec", root, "cat"]]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out.length).toBe(payload.length);
    expect(Buffer.from(out).equals(Buffer.from(payload))).toBe(true);
  });

  test("create sends the objects on stdin and parses one printed document per object", async () => {
    const { secret, pod } = renderSandboxObjects(spec(), kubeEnv(), { proxyHost: CLUSTER_IP, mounts: [] });
    // kubectl prints each created object as its own JSON document.
    const { spawn, calls } = stubSpawn(() => `${JSON.stringify(secret, null, 2)}\n${JSON.stringify({ ...pod, status: { phase: "Pending" } }, null, 2)}\n`);
    const created = await new KubectlClient("orch", spawn).create([secret, pod]);
    expect(calls[0]!.argv).toEqual(["kubectl", "create", "-n", "orch", "-o", "json", "-f", "-"]);
    expect(calls[0]!.argv.join(" ")).not.toContain(TOKEN);
    expect(JSON.parse(calls[0]!.stdin)).toEqual({ apiVersion: "v1", kind: "List", items: [secret, pod] });
    expect(created.map((o) => `${o.kind}/${o.metadata.name}`)).toEqual([`Secret/${RUN_NAME}`, `Pod/${RUN_NAME}`]);
  });

  test("deleteByLabel deletes every kind by selector and waits", async () => {
    const { spawn, calls } = stubSpawn();
    await new KubectlClient("orch", spawn).deleteByLabel(RUN_OBJECT_KINDS, "orch.runner=r1");
    expect(calls[0]!.argv).toEqual([
      "kubectl", "delete", "pod,service,secret,networkpolicy.networking.k8s.io", "-n", "orch", "-l", "orch.runner=r1",
      "--ignore-not-found", "--wait", "--grace-period=1",
    ]);
  });

  test("getPod returns null for a missing pod and the status otherwise", async () => {
    const missing = stubSpawn(() => "");
    expect(await new KubectlClient("orch", missing.spawn).getPod("p")).toBeNull();
    const found = stubSpawn(() => JSON.stringify({ kind: "Pod", status: { phase: "Running" } }));
    expect(await new KubectlClient("orch", found.spawn).getPod("p")).toEqual({ phase: "Running" });
    expect(found.calls[0]!.argv).toEqual(["kubectl", "get", "pod", "p", "-n", "orch", "-o", "json", "--ignore-not-found"]);
  });
});
