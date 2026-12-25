import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_ENV_NAMES } from "../../server/src/config";
import { loadConfig } from "../src/config";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import { type KubeEnv, renderEgressObjects, renderSandboxObjects } from "../src/sandbox/kubernetes";

// Renders deploy/helm/agent-orchestrator and checks it against the code it deploys: the runner's real config loader,
// the provider's labels and kubectl calls, and the server's secret env names. Skipped without `helm` on PATH.
const CHART = join(import.meta.dir, "../../../deploy/helm/agent-orchestrator");
const EXAMPLE = join(CHART, "ci/example-values.yaml");
const GITEA = join(CHART, "ci/gitea-values.yaml");
const helm = Bun.which("helm");

/** The slices of rendered manifests these tests read. */
interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { fieldRef?: { fieldPath: string }; secretKeyRef?: { name: string; key: string } };
}
interface ContainerView {
  name: string;
  env?: EnvVar[];
  volumeMounts?: { name: string; mountPath: string }[];
  ports?: { name?: string; containerPort?: number; hostPort?: number; protocol?: string }[];
  securityContext?: { allowPrivilegeEscalation?: boolean; privileged?: boolean; runAsUser?: number; capabilities?: { drop?: string[]; add?: string[] } };
}
interface PodSpecView {
  securityContext?: { runAsNonRoot?: boolean; runAsUser?: number; runAsGroup?: number; seccompProfile?: { type: string } };
  hostNetwork?: boolean;
  hostPID?: boolean;
  hostIPC?: boolean;
  initContainers?: ContainerView[];
  containers: ContainerView[];
  volumes?: Record<string, unknown>[];
  nodeSelector?: Record<string, string>;
  tolerations?: unknown[];
  serviceAccountName?: string;
}
interface VolumeView {
  name: string;
  configMap?: { name: string };
  persistentVolumeClaim?: { claimName: string };
  secret?: { secretName: string; items?: { key: string; path: string }[] };
}
interface Manifest {
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  data?: Record<string, string>;
  rules?: unknown[];
  roleRef?: { name: string };
  subjects?: unknown[];
  spec?: {
    template?: { metadata: { labels: Record<string, string> }; spec: PodSpecView };
    podSelector?: { matchLabels: Record<string, string> };
    policyTypes?: string[];
    ingress?: unknown[];
  };
}

function run(args: string[]): { code: number; out: string } {
  const proc = Bun.spawnSync([helm ?? "helm", ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

function render(...args: string[]): Manifest[] {
  return renderRelease("rel", ...args);
}

function renderRelease(release: string, ...args: string[]): Manifest[] {
  const { code, out } = run(["template", release, CHART, "-n", "orch", ...args]);
  if (code !== 0) throw new Error(`helm template failed: ${out}`);
  // helm's own output: every document is a Kubernetes object.
  return out
    .split(/^---\s*$/m)
    .map((doc) => Bun.YAML.parse(doc))
    .filter((o): o is Manifest => o !== null && typeof o === "object" && "kind" in o);
}

const find = (objs: Manifest[], kind: string, pred: (o: Manifest) => boolean = () => true) => objs.filter((o) => o.kind === kind && pred(o));
const one = (objs: Manifest[], kind: string, pred?: (o: Manifest) => boolean): Manifest => {
  const found = find(objs, kind, pred);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const podSpec = (o: Manifest): PodSpecView => o.spec!.template!.spec;
const volumes = (spec: PodSpecView) => (spec.volumes ?? []) as unknown as VolumeView[];
const isGitea = (o: Manifest) => o.metadata.labels?.["app.kubernetes.io/name"] === "gitea";

const RESTRICTED_VOLUMES = ["configMap", "secret", "persistentVolumeClaim", "emptyDir", "projected", "downwardAPI", "csi", "ephemeral"];

/** The Pod Security Standards `restricted` profile, as far as a pod spec shows it. */
function assertRestricted(spec: PodSpecView, label: string) {
  const pod = spec.securityContext ?? {};
  expect(pod.runAsNonRoot, label).toBe(true);
  expect(typeof pod.runAsUser === "number" && pod.runAsUser > 0, `${label} numeric non-root runAsUser`).toBe(true);
  expect(typeof pod.runAsGroup, label).toBe("number");
  expect(pod.seccompProfile?.type, label).toBe("RuntimeDefault");
  expect([spec.hostNetwork, spec.hostPID, spec.hostIPC].some(Boolean), `${label} host namespaces`).toBe(false);
  for (const c of [...(spec.initContainers ?? []), ...spec.containers]) {
    const sc = c.securityContext ?? {};
    expect(sc.allowPrivilegeEscalation, `${label}/${c.name}`).toBe(false);
    expect(sc.capabilities?.drop, `${label}/${c.name}`).toContain("ALL");
    expect((sc.capabilities?.add ?? []).filter((cap) => cap !== "NET_BIND_SERVICE"), `${label}/${c.name}`).toEqual([]);
    expect(sc.privileged, `${label}/${c.name}`).toBeFalsy();
    expect(sc.runAsUser, `${label}/${c.name}`).not.toBe(0);
    for (const p of c.ports ?? []) expect(p.hostPort, `${label}/${c.name} hostPort`).toBeUndefined();
  }
  for (const v of spec.volumes ?? []) {
    const kinds = Object.keys(v).filter((k) => k !== "name");
    expect(kinds.length === 1 && RESTRICTED_VOLUMES.includes(kinds[0]!), `${label} volume ${String(v.name)}: ${kinds.join(",")}`).toBe(true);
  }
}

describe.skipIf(!helm)("helm chart", () => {
  let root: string;
  let example: Manifest[];
  let defaults: Manifest[];
  let gitea: Manifest[];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "helm-chart-"));
    example = render("-f", EXAMPLE);
    defaults = render();
    gitea = render("-f", GITEA);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("lints with default, example and Gitea values", () => {
    for (const args of [[], ["-f", EXAMPLE], ["-f", GITEA], ["-f", EXAMPLE, "-f", GITEA]]) {
      const { code, out } = run(["lint", CHART, ...args]);
      expect(code, out).toBe(0);
    }
  });

  test("default values render the server only", () => {
    expect(find(defaults, "StatefulSet")).toEqual([]);
    expect(find(defaults, "Role")).toEqual([]);
    one(defaults, "Deployment");
  });

  test("a release name at helm's 53-character limit still gives DNS-label Service names, referenced consistently", () => {
    const objs = renderRelease("r".repeat(53));
    const server = one(objs, "Service");
    expect(server.metadata.name.length).toBeLessThanOrEqual(63);
    expect(server.metadata.name).toEndWith("-server");
    // The suffixed name is cut the same way everywhere: the Deployment's config, secret and claim all resolve.
    const names = new Set(objs.map((o) => `${o.kind}/${o.metadata.name}`));
    for (const v of volumes(podSpec(one(objs, "Deployment")))) {
      if (v.configMap) expect(names).toContain(`ConfigMap/${v.configMap.name}`);
      if (v.secret) expect(names).toContain(`Secret/${v.secret.secretName}`);
      if (v.persistentVolumeClaim) expect(names).toContain(`PersistentVolumeClaim/${v.persistentVolumeClaim.claimName}`);
    }
  });

  test("each runner's runner.json loads with the real loader, wired to its StatefulSet and claim", async () => {
    const statefulSets = find(example, "StatefulSet");
    expect(statefulSets).toHaveLength(1);
    for (const sts of statefulSets) {
      const pod = podSpec(sts);
      const container = pod.containers[0]!;
      const vols = volumes(pod);
      const cm = one(example, "ConfigMap", (o) => o.metadata.name === vols.find((v) => v.name === "config")?.configMap?.name);
      const json = JSON.parse(cm.data!["runner.json"]!);
      const dataMount = container.volumeMounts!.find((m) => m.name === "data")!;
      const dataClaim = vols.find((v) => v.name === "data")?.persistentVolumeClaim?.claimName;
      expect(json.dataDir).toBe(dataMount.mountPath);
      expect(json.sandbox.kubernetes.dataClaim).toBe(dataClaim);
      one(example, "PersistentVolumeClaim", (o) => o.metadata.name === dataClaim);

      const env = new Map(container.env!.map((e) => [e.name, e]));
      expect(env.get("POD_IP")?.valueFrom?.fieldRef?.fieldPath).toBe("status.podIP");
      expect(env.get("NODE_NAME")?.valueFrom?.fieldRef?.fieldPath).toBe("spec.nodeName");
      expect(env.get("HOME")?.value?.startsWith(`${dataMount.mountPath}/`)).toBe(true);
      expect(env.get("ORCH_RUNNER_TOKEN")?.valueFrom?.secretKeyRef?.name).toBe("orch-runner-k8s");
      expect(container.volumeMounts!.find((m) => m.name === "config")?.mountPath).toBe(env.get("ORCH_RUNNER_CONFIG")!.value!);

      // The loader needs a real dataDir; everything else is as rendered.
      const path = join(root, `${sts.metadata.name}.json`);
      writeFileSync(path, JSON.stringify({ ...json, dataDir: join(root, sts.metadata.name) }));
      const config = await loadConfig(path, {
        env: { POD_IP: "10.0.0.5", NODE_NAME: "node-a", ORCH_RUNNER_TOKEN: "t" },
        readNamespace: () => sts.metadata.namespace,
      });
      expect(config.token).toBe("t");
      if (config.sandbox.provider !== "kubernetes") throw new Error(`provider ${config.sandbox.provider}`);
      const k8s = config.sandbox.kubernetes;
      expect(k8s).toMatchObject({
        sandboxHost: "10.0.0.5",
        nodeName: "node-a",
        namespace: sts.metadata.namespace!,
        runtimeClassName: "gvisor",
        imagePullSecrets: ["regcred"],
        egressImage: "registry.example.com/orch/egress:latest",
        sandboxImage: "registry.example.com/orch/sandbox-omp:latest",
      });
      // Sandboxes are pinned to the runner's node: the runner must schedule where they can.
      expect(pod.nodeSelector).toEqual(k8s.nodeSelector);
      expect(pod.tolerations).toEqual(k8s.tolerations);
      // The egress policy selects the runner pod by these, so they must be the pod's own labels.
      expect(k8s.runnerPodLabels).toEqual(sts.spec!.template!.metadata!.labels!);

      // The provider's own pods, from this config, pass the same profile as the chart's.
      const kubeEnv: KubeEnv = {
        runnerId: config.runnerId,
        dataDir: config.dataDir,
        ports: config.ports,
        k8s,
        egressResources: config.sandbox.resources.egress,
        uid: 1000,
        gid: 1000,
      };
      const runSpec = { runId: "01J0000000000000000000ABCD", network: { mode: "gateway_only" as const, allow: [] } };
      assertRestricted(renderEgressObjects(runSpec, kubeEnv).pod.spec, "egress pod");
      const sandbox = renderSandboxObjects({ ...runSpec, image: "orch/sandbox-omp:latest", env: {}, cpus: 1, memoryMb: 1024 }, kubeEnv, {
        proxyHost: "10.96.0.7",
        mounts: [],
      });
      assertRestricted(sandbox.pod.spec, "sandbox pod");
    }
  });

  test("the slots of a runner reach its config", async () => {
    const slots = { maxConcurrentJobs: 5, maxManagers: 3, maxAssistants: 0 };
    const objs = render(
      ...Object.entries({ name: "a", id: "R0", token: "t", ...slots }).flatMap(([key, value]) => ["--set", `runners.list[0].${key}=${value}`]),
    );
    const json = JSON.parse(one(objs, "ConfigMap", (o) => o.metadata.name.endsWith("-runner-a")).data!["runner.json"]!);
    const path = join(root, "slots.json");
    writeFileSync(path, JSON.stringify({ ...json, dataDir: join(root, "slots") }));
    const config = await loadConfig(path, { env: { POD_IP: "10.0.0.5", ORCH_RUNNER_TOKEN: "t", NODE_NAME: "n" }, readNamespace: () => "ns" });
    expect(config).toMatchObject(slots);
  });

  test("sandbox resources reach the runner config, overridable down to one field per runner, and roll its pod", async () => {
    const runners = ["a", "b"].flatMap((name, i) => [
      "--set", `runners.list[${i}].name=${name}`, "--set", `runners.list[${i}].id=R${i}`, "--set", `runners.list[${i}].token=t`,
    ]);
    /** Per runner: the resources the real loader reads, and the pod template. */
    const load = async (...args: string[]) => {
      const objs = render(...runners, ...args);
      return Promise.all(
        ["a", "b"].map(async (name) => {
          const named = (o: Manifest) => o.metadata.name.endsWith(`-runner-${name}`);
          const json = JSON.parse(one(objs, "ConfigMap", named).data!["runner.json"]!);
          const path = join(root, `resources-${name}.json`);
          writeFileSync(path, JSON.stringify({ ...json, dataDir: join(root, `resources-${name}`) }));
          const { sandbox } = await loadConfig(path, { env: { POD_IP: "10.0.0.5", ORCH_RUNNER_TOKEN: "t", NODE_NAME: "n" }, readNamespace: () => "ns" });
          return { rendered: json.sandbox.resources, resources: sandbox.resources, template: one(objs, "StatefulSet", named).spec!.template };
        }),
      );
    };
    const [a, b] = await load();
    expect(a!.rendered).toEqual({
      egress: { cpu: "250m", memory: "512Mi" },
      sandbox: { cpu: "1", memory: "2Gi" },
      manager: { cpu: "500m", memory: "1Gi" },
    });
    // The chart's defaults are the runner's own.
    expect(a!.resources).toEqual(DEFAULT_SANDBOX_RESOURCES);
    expect(b!.resources).toEqual(DEFAULT_SANDBOX_RESOURCES);

    const defaultsChanged = await load("--set", "runners.defaults.sandbox.resources.egress.memory=256Mi");
    for (const r of defaultsChanged) {
      expect(r.resources).toEqual({ ...DEFAULT_SANDBOX_RESOURCES, egress: { cpus: 0.25, memoryMb: 256 } });
      expect(r.template).not.toEqual(a!.template);
    }

    const [one_, other] = await load("--set", "runners.list[0].sandbox.resources.sandbox.memory=4Gi");
    expect(one_!.resources).toEqual({ ...DEFAULT_SANDBOX_RESOURCES, sandbox: { cpus: 1, memoryMb: 4096 } });
    expect(one_!.template).not.toEqual(a!.template);
    expect(other).toEqual(b!);

    // A null block, sub-block or field of a runner keeps the (changed) chart default, and the fields beside it count.
    const defaults256 = ["--set", "runners.defaults.sandbox.resources.egress.memory=256Mi"];
    const own = "runners.list[0].sandbox.resources";
    for (const [json, expected] of [
      [`${own}=null`, defaultsChanged[0]!.resources],
      [`${own}={"egress":null,"manager":{"cpu":1}}`, { ...defaultsChanged[0]!.resources, manager: { cpus: 1, memoryMb: 1024 } }],
      [`${own}={"egress":{"cpu":1,"memory":null}}`, { ...defaultsChanged[0]!.resources, egress: { cpus: 1, memoryMb: 256 } }],
    ] as const) {
      const [withNull] = await load(...defaults256, "--set-json", json);
      expect(withNull!.resources, json).toEqual(expected);
      expect(JSON.stringify(withNull!.rendered), json).not.toContain("null");
    }
    // In `runners.defaults`, helm removes the key: the runner's built-in default applies.
    const [removed] = await load("--set-json", "runners.defaults.sandbox.resources.egress=null");
    expect(removed!.rendered).not.toHaveProperty("egress");
    expect(removed!.resources).toEqual(DEFAULT_SANDBOX_RESOURCES);

    // The runner pod's own `resources` are a separate setting.
    const [pod] = await load("--set", "runners.defaults.resources.requests.cpu=2");
    expect(pod!.resources).toEqual(DEFAULT_SANDBOX_RESOURCES);
  });

  test("runner ingress admits only the runner's own egress pods, on MCP and gateway", () => {
    const runnerMaps = find(example, "ConfigMap", (o) => "runner.json" in (o.data ?? {}));
    expect(runnerMaps).toHaveLength(1);
    for (const cm of runnerMaps) {
      const json = JSON.parse(cm.data!["runner.json"]!);
      const policy = one(example, "NetworkPolicy", (o) => o.metadata.name === cm.metadata.name);
      expect(policy.spec!.policyTypes).toEqual(["Ingress"]);
      expect(policy.spec!.ingress).toEqual([
        {
          from: [{ podSelector: { matchLabels: { "orch.role": "egress", "app.kubernetes.io/managed-by": "orch-runner", "orch.runner": json.runnerId } } }],
          ports: [
            { protocol: "TCP", port: json.ports?.mcp ?? 7802 },
            { protocol: "TCP", port: json.ports?.gateway ?? 7804 },
          ],
        },
      ]);
      const sts = one(example, "StatefulSet", (o) => o.metadata.name === cm.metadata.name);
      expect(sts.spec!.template!.metadata.labels).toMatchObject(policy.spec!.podSelector!.matchLabels);
    }
    const baseline = one(example, "NetworkPolicy", (o) => o.metadata.name.endsWith("-sandbox-baseline"));
    expect(baseline.spec).toEqual({
      podSelector: { matchLabels: { "orch.role": "sandbox", "app.kubernetes.io/managed-by": "orch-runner" } },
      policyTypes: ["Ingress", "Egress"],
    });
  });

  test("no chart object carries the label the runner reaps by", () => {
    for (const o of [...example, ...gitea]) {
      expect(o.metadata.labels?.["orch.runner"]).toBeUndefined();
      expect(o.spec?.template?.metadata.labels["orch.runner"]).toBeUndefined();
    }
  });

  test("the runner Role grants exactly the provider's kubectl calls", () => {
    const role = one(example, "Role");
    expect(role.rules).toEqual([
      { apiGroups: [""], resources: ["pods"], verbs: ["create", "delete", "get", "list", "watch"] },
      { apiGroups: [""], resources: ["pods/exec"], verbs: ["create", "get"] },
      { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
      { apiGroups: [""], resources: ["services"], verbs: ["create", "delete", "get", "list", "watch"] },
      { apiGroups: [""], resources: ["secrets"], verbs: ["create", "delete", "get", "list", "watch"] },
      { apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["create", "delete", "get", "list", "watch"] },
    ]);
    const binding = one(example, "RoleBinding");
    const sa = one(example, "ServiceAccount");
    expect(binding.roleRef!.name).toBe(role.metadata.name);
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: sa.metadata.name, namespace: sa.metadata.namespace }]);
    expect(find(example, "StatefulSet").map((s) => podSpec(s).serviceAccountName)).toEqual([sa.metadata.name]);
  });

  test("server and runner pods pass the restricted profile", () => {
    for (const objs of [defaults, example]) {
      for (const o of [...find(objs, "Deployment"), ...find(objs, "StatefulSet")]) assertRestricted(podSpec(o), o.metadata.name);
    }
  });

  test("the server reads its secrets from the env names the config loader overlays", () => {
    const pod = podSpec(one(example, "Deployment"));
    const container = pod.containers[0]!;
    const fromSecret = container.env!.filter((e) => e.valueFrom?.secretKeyRef).map((e) => e.name);
    expect(fromSecret.sort()).toEqual([...SECRET_ENV_NAMES].sort());
    const cm = one(example, "ConfigMap", (o) => "orch.server.json" in (o.data ?? {}));
    const json = JSON.parse(cm.data!["orch.server.json"]!);
    expect(json).toMatchObject({ bind: "0.0.0.0:7800", publicUrl: "https://orch.example.com", github: { kind: "app" } });
    expect(container.env!.find((e) => e.name === "ORCH_SERVER_CONFIG")?.value).toBe("/etc/orch/orch.server.json");
    // The App key is mounted where the config points.
    const keyMount = container.volumeMounts!.find((m) => json.github.privateKeyPath.startsWith(`${m.mountPath}/`))!;
    expect(volumes(pod).find((v) => v.name === keyMount.name)?.secret?.items).toEqual([
      { key: "github-app.pem", path: json.github.privateKeyPath.slice(keyMount.mountPath.length + 1) },
    ]);
  });

  test("rotating a chart-managed secret changes the pod template", () => {
    const runner = ["--set", "runners.list[0].name=a", "--set", "runners.list[0].id=R1"];
    const templates = (session: string, token: string) => {
      const objs = render("--set", `server.secrets.sessionSecret=${session}`, ...runner, "--set", `runners.list[0].token=${token}`);
      return { server: one(objs, "Deployment").spec!.template, runner: one(objs, "StatefulSet").spec!.template };
    };
    const before = templates("a".repeat(32), "token-1");
    const rotatedSession = templates("b".repeat(32), "token-1");
    const rotatedToken = templates("a".repeat(32), "token-2");
    expect(rotatedSession.server).not.toEqual(before.server);
    expect(rotatedSession.runner).toEqual(before.runner);
    expect(rotatedToken.runner).not.toEqual(before.runner);
    expect(rotatedToken.server).toEqual(before.server);
    // Hashes only: the secrets themselves never land in a pod template.
    expect(JSON.stringify(rotatedToken)).not.toContain("token-2");
  });

  test("runners never share the server's namespace", () => {
    const runnerObjects = (objs: Manifest[]) => objs.filter((o) => o.metadata.labels?.["app.kubernetes.io/component"] === "runner");
    const serverPolicyNamespace = (objs: Manifest[]) => {
      const peer = one(objs, "NetworkPolicy", (o) => o.metadata.name.endsWith("-server")).spec!.ingress![0] as { from: { namespaceSelector: { matchLabels: Record<string, string> } }[] };
      return peer.from[0]!.namespaceSelector.matchLabels["kubernetes.io/metadata.name"];
    };
    // Explicit, as in the example values.
    expect(runnerObjects(example).length).toBeGreaterThan(0);
    for (const o of runnerObjects(example)) expect(o.metadata.namespace).toBe("orch-sandboxes");
    expect(serverPolicyNamespace(example)).toBe("orch-sandboxes");
    // Unset: derived from the release namespace, never equal to it.
    const derived = render("--set", "runners.list[0].name=a", "--set", "runners.list[0].id=R1", "--set", "runners.list[0].token=t");
    for (const o of runnerObjects(derived)) expect(o.metadata.namespace).toBe("orch-runners");
    expect(serverPolicyNamespace(derived)).toBe("orch-runners");
    for (const o of derived.filter((o) => o.metadata.labels?.["app.kubernetes.io/component"] === "server")) expect(o.metadata.namespace).toBe("orch");
  });

  test("Gitea renders only when enabled, into its own namespace", () => {
    expect(defaults.filter(isGitea)).toEqual([]);
    expect(example.filter(isGitea)).toEqual([]);
    const objs = gitea.filter(isGitea);
    expect(objs.map((o) => o.kind).sort()).toEqual(["ConfigMap", "Deployment", "Ingress", "NetworkPolicy", "PersistentVolumeClaim", "Service"]);
    // Every Gitea object, not just the labelled ones: the chart renders nothing else for it.
    expect(gitea.length - objs.length).toBe(defaults.length);
    for (const o of objs) expect(o.metadata.namespace).toBe("orch-gitea");
    // The backup helper pod is never part of a release.
    expect(find(gitea, "Pod")).toEqual([]);
    const explicit = render("-f", GITEA, "--set", "gitea.namespace=git").filter(isGitea);
    expect(explicit).toHaveLength(objs.length);
    for (const o of explicit) expect(o.metadata.namespace).toBe("git");
    // The release namespace is allowed (no server Role, no service account tokens in either pod).
    for (const o of render("-f", GITEA, "--set", "gitea.namespace=orch").filter(isGitea)) expect(o.metadata.namespace).toBe("orch");
  });

  test("the Gitea pod and the volume-shell pod pass the restricted profile, on the kept data claim", () => {
    const deployment = one(gitea, "Deployment", isGitea);
    assertRestricted(podSpec(deployment), "gitea");
    const shell = one(render("-f", GITEA, "--show-only", "templates/gitea/volume-shell.yaml", "--set", "gitea.volumeShell.enabled=true"), "Pod");
    expect(shell.metadata.namespace).toBe("orch-gitea");
    // Never selected by the Service.
    expect(shell.metadata.labels?.["app.kubernetes.io/name"]).not.toBe("gitea");
    const shellSpec = shell.spec as unknown as PodSpecView;
    assertRestricted(shellSpec, "gitea-volume-shell");
    const pvc = one(gitea, "PersistentVolumeClaim", isGitea);
    expect(pvc.metadata.name).toBe("gitea-data");
    expect(pvc.metadata.annotations?.["helm.sh/resource-policy"]).toBe("keep");
    for (const spec of [podSpec(deployment), shellSpec]) {
      expect(volumes(spec).find((v) => v.name === "data")?.persistentVolumeClaim?.claimName).toBe(pvc.metadata.name);
    }
  });

  test("Gitea admits only the server, runner pods and the ingress controller, on 3000", () => {
    const objs = render("-f", EXAMPLE, "-f", GITEA);
    const policy = one(objs, "NetworkPolicy", isGitea);
    const deployment = one(objs, "Deployment", isGitea);
    expect(deployment.spec!.template!.metadata.labels).toMatchObject(policy.spec!.podSelector!.matchLabels);
    expect(policy.spec!.policyTypes).toEqual(["Ingress"]);
    const podLabels = (component: string) => ({ "app.kubernetes.io/name": "agent-orchestrator", "app.kubernetes.io/instance": "rel", "app.kubernetes.io/component": component });
    const runnerLabels = podLabels("runner");
    expect(policy.spec!.ingress).toEqual([
      {
        from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "orch" } }, podSelector: { matchLabels: podLabels("server") } }],
        ports: [{ protocol: "TCP", port: 3000 }],
      },
      // Namespace and pod labels in one peer: sandbox and egress pods in the runners' namespace do not match.
      {
        from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "orch-sandboxes" } }, podSelector: { matchLabels: runnerLabels } }],
        ports: [{ protocol: "TCP", port: 3000 }],
      },
      { from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress-nginx" } } }], ports: [{ protocol: "TCP", port: 3000 }] },
    ]);
    for (const sts of find(objs, "StatefulSet")) expect(sts.spec!.template!.metadata.labels).toMatchObject(runnerLabels);
    const server = one(objs, "Deployment", (o) => !isGitea(o));
    expect(server.metadata.namespace).toBe("orch");
    expect(server.spec!.template!.metadata.labels).toMatchObject(podLabels("server"));
    expect(podSpec(deployment).containers[0]!.ports).toEqual([{ name: "http", containerPort: 3000, protocol: "TCP" }]);
  });

  test("no ConfigMap carries a secret, and the chart renders no Secret for Gitea", () => {
    const sentinels: Record<string, string> = {};
    const args = ["-f", GITEA, "--set", "runners.list[0].name=a", "--set", "runners.list[0].id=R1"];
    for (const key of ["sessionSecret", "authPassword", "githubToken", "githubClientSecret", "githubWebhookSecret", "githubAppPrivateKey", "matrixAccessToken", "giteaToken"]) {
      sentinels[key] = `sentinel-${key}-7f3a9c`;
      args.push("--set", `server.secrets.${key}=${sentinels[key]}`);
    }
    sentinels.runnerToken = "sentinel-runnerToken-7f3a9c";
    args.push("--set", `runners.list[0].token=${sentinels.runnerToken}`);
    const objs = render(...args);
    // Not vacuous: every sentinel did render, into a Secret.
    const secretData = find(objs, "Secret").flatMap((s) => Object.values(s.data ?? {}).map((v) => Buffer.from(v, "base64").toString()));
    for (const value of Object.values(sentinels)) expect(secretData).toContain(value);
    const maps = find(objs, "ConfigMap");
    expect(maps.some(isGitea)).toBe(true);
    for (const cm of maps) {
      for (const [key, value] of Object.entries(cm.data ?? {})) {
        expect(key, `${cm.metadata.name}/${key}`).not.toMatch(/SECRET_KEY|INTERNAL_TOKEN|JWT_SECRET/);
        for (const sentinel of Object.values(sentinels)) expect(value, `${cm.metadata.name}/${key}`).not.toContain(sentinel);
      }
    }
    expect(find(objs, "Secret", (o) => o.metadata.namespace === "orch-gitea")).toEqual([]);
  });

  test("values that cannot work fail rendering", () => {
    const runner = ["--set", "runners.list[0].name=a", "--set", "runners.list[0].id=R1"];
    for (const [args, message] of [
      [runner, "needs exactly one of token or existingSecret"],
      [[...runner, "--set", "runners.list[0].token=t", "--set", "runners.list[0].storage.accessMode=ReadWriteOncePod"], "ReadWriteOncePod cannot work"],
      [["--set", "ingress.enabled=true", "--set", "ingress.host=orch.example.com"], 'auth.mode "none" exposes an unauthenticated server'],
      [[...runner, "--set", "runners.list[0].token=t", "--set", "runners.namespace=orch"], "runners.namespace must differ from the release namespace"],
      // Also without runners: a later upgrade can add them.
      [["--set", "gitea.enabled=true", "--set", "gitea.namespace=orch-runners"], 'gitea.namespace "orch-runners" must differ from the runners namespace'],
      [["--set", "gitea.enabled=true", "--set", "runners.namespace=shared", "--set", "gitea.namespace=shared"], 'gitea.namespace "shared" must differ from the runners namespace'],
      [["--set", "gitea.enabled=true", "--set", "runners.namespace=orch-gitea"], 'gitea.namespace "orch-gitea" must differ from the runners namespace'],
      [["--set", "gitea.enabled=true", "--set", "gitea.secrets.secretKey=s"], "gitea.secrets.secretKey: the only key is existingSecret"],
      [["--set", "gitea.enabled=true", "--set", "gitea.extraSettings.GITEA__security__INSTALL_LOCK=false"], "the chart manages this setting"],
      [["--set", "gitea.enabled=true", "--set", "gitea.extraSettings.GITEA__security__SECRET_KEY__FILE=/x"], "the chart manages this setting"],
      [["--set", "gitea.enabled=true", "--set", "gitea.extraSettings.GITEA__mailer__PASSWD=p"], "looks like a secret"],
      [["--set", "gitea.enabled=true", "--set", "gitea.extraSettings.GITEA__metrics__TOKEN=t"], "looks like a secret"],
      [["--set", "gitea.enabled=true", "--set", "gitea.image.tag=latest"], "gitea.image.tag must pin a version"],
      [["--set", "gitea.enabled=true", "--set", "gitea.server.rootUrl=https://other.example.com/"], "must equal gitea.server.domain"],
      [["--set", "gitea.enabled=true", "--set", "gitea.service.ssh.port=22"], "gitea.service.ssh: SSH is disabled"],
      [["--set", "server.config.gitea.token=t"], "server.config must not hold secrets"],
    ] as const) {
      const { code, out } = run(["template", "rel", CHART, "-n", "orch", ...args]);
      expect(code).not.toBe(0);
      expect(out).toContain(message);
    }
  });
});
