/**
 * Kubernetes sandbox provider: the docker provider's design, mapped onto pods in the runner's namespace.
 *
 * Per run (`<r>` = lowercased run id; every object labelled `orch.runner`, `orch.run`, `orch.role`):
 * - NetworkPolicies, created before any pod so no pod of the run ever runs unpoliced. They stand in for docker's
 *   `--internal` network: the sandbox pod (`orch-run-<r>`) may talk only to its egress pod on 3128 and accepts no
 *   ingress. The egress pod (`orch-egress-<r>`) accepts only its sandbox, and may reach the runner's MCP and gateway
 *   ports (`sandboxHost` as an ipBlock), DNS, and, in `open` mode or with a non-empty `allowlist`, ports 80/443
 *   anywhere except link-local ranges (cloud metadata). Private ranges stay reachable, as they are from the docker
 *   egress container.
 * - The egress pod runs the same squid image and squid.conf as docker (a Secret, mounted at `/etc/squid/orch.conf`).
 *   Squid still enforces the domain allowlist and the runner ports: the policies only bound which addresses and
 *   ports squid can reach at all. A ClusterIP Service fronts it; the sandbox's proxy URL holds the Service IP, so
 *   the sandbox needs no DNS and gets none.
 * - The sandbox pod (`sleep infinity` under tini, image ENTRYPOINT kept) runs as the runner's uid/gid under the
 *   restricted pod security profile. Its run env (the gateway bearer) comes from an immutable Secret through
 *   `envFrom`, so the token is in neither kubectl argv nor the Pod spec. Every mount is a subPath of the runner's
 *   data PVC, which the runner pod mounts at `dataDir`; mounts from elsewhere cannot be expressed (see
 *   `mountToSubPath`).
 * - With `nodeName` (`NODE_NAME`) the sandbox pod is pinned to the runner's node, so a ReadWriteOnce claim works.
 *
 * None of this isolates anything without a CNI that enforces NetworkPolicy: the API server accepts the policies
 * either way, and the runner cannot tell.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readdir, realpath, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join, relative, sep } from "node:path";
import { DEFAULT_SANDBOX_IMAGE } from "@orch/protocol";
import { z } from "zod";
import { isUnusableRunnerIp, type KubernetesSandboxConfig, RUNNER_OWNED_DIRS, type RunnerConfig } from "../config";
import type { Resources } from "../resources";
import { renderSquidConf } from "./egress";
import { capture, type GuardProbeLimits, HOME_HINT, hostUrl, isSandboxReady, probeGuard, waitFor, WaitTimeoutError, writeConfigFiles } from "./files";
import { type CreateSandbox, type Mount, type Sandbox, type SandboxFile, type SandboxProcess, type SandboxProvider, sinkToWritable, sortMountsByDepth } from "./types";
/** squid's uid/gid in `orch/egress` (pinned in docker/egress/Dockerfile). */
export const EGRESS_UID = 31;
export const EGRESS_GID = 31;
const PROXY_PORT = 3128;
const READY_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 1000;
const SANDBOX_CONTAINER = "sandbox";
const EGRESS_CONTAINER = "egress";
const INIT_HOME_CONTAINER = "init-home";
/** Every kind `create()` makes; `destroy()` and `reap()` delete exactly these. */
export const RUN_OBJECT_KINDS = ["pod", "service", "secret", "networkpolicy.networking.k8s.io"] as const;
/** Container waiting reasons that never resolve by waiting. */
const FAIL_FAST_REASONS: Record<string, true> = {
  ErrImagePull: true,
  ImagePullBackOff: true,
  InvalidImageName: true,
  CreateContainerConfigError: true,
  CreateContainerError: true,
};
/** `kubectl exec` has no workdir flag: cd first; cwd and argv stay positional, never script text. */
const EXEC_CD = 'cd -- "$1" || exit 126; shift; exec "$@"';

export interface ObjectMeta {
  name: string;
  labels: Record<string, string>;
}

export interface KubeObject {
  apiVersion: string;
  kind: string;
  metadata: ObjectMeta;
  [field: string]: unknown;
}

export interface VolumeMount {
  name: string;
  mountPath: string;
  subPath?: string;
  readOnly?: boolean;
}

export interface ContainerManifest {
  name: string;
  image: string;
  args?: string[];
  command?: string[];
  env?: { name: string; value: string }[];
  envFrom?: { secretRef: { name: string } }[];
  ports?: { containerPort: number; protocol: "TCP" }[];
  readinessProbe?: Record<string, unknown>;
  resources?: { requests: Record<string, string>; limits: Record<string, string> };
  securityContext: { allowPrivilegeEscalation: false; capabilities: { drop: ["ALL"] } };
  volumeMounts: VolumeMount[];
}

export interface PodManifest extends KubeObject {
  kind: "Pod";
  spec: {
    securityContext: { runAsNonRoot: true; runAsUser: number; runAsGroup: number; seccompProfile: { type: "RuntimeDefault" } };
    initContainers?: ContainerManifest[];
    containers: ContainerManifest[];
    volumes: Record<string, unknown>[];
    restartPolicy: "Never";
    automountServiceAccountToken: false;
    enableServiceLinks: false;
    terminationGracePeriodSeconds: number;
    runtimeClassName?: string;
    nodeSelector?: Record<string, string>;
    tolerations?: KubernetesSandboxConfig["tolerations"];
    imagePullSecrets?: { name: string }[];
    affinity?: Record<string, unknown>;
  };
}

export interface SecretManifest extends KubeObject {
  kind: "Secret";
  type: "Opaque";
  immutable: true;
  stringData: Record<string, string>;
}

export interface ServiceManifest extends KubeObject {
  kind: "Service";
  spec: { type: "ClusterIP"; selector: Record<string, string>; ports: { name: string; protocol: "TCP"; port: number; targetPort: number }[] };
}

type PolicyPort = { protocol: "TCP" | "UDP"; port: number };
type PolicyPeer = { podSelector: { matchLabels: Record<string, string> } } | { ipBlock: { cidr: string; except?: string[] } };

export interface NetworkPolicyManifest extends KubeObject {
  kind: "NetworkPolicy";
  spec: {
    podSelector: { matchLabels: Record<string, string> };
    policyTypes: ["Ingress", "Egress"];
    ingress: { from: PolicyPeer[]; ports: PolicyPort[] }[];
    egress: { to?: PolicyPeer[]; ports: PolicyPort[] }[];
  };
}

const ContainerStatus = z.looseObject({
  name: z.string(),
  state: z
    .looseObject({
      waiting: z.looseObject({ reason: z.string().optional(), message: z.string().optional() }).optional(),
      running: z.looseObject({}).optional(),
      terminated: z.looseObject({ exitCode: z.number().optional(), reason: z.string().optional(), message: z.string().optional() }).optional(),
    })
    .optional(),
});
const PodStatusView = z.looseObject({
  phase: z.string().optional(),
  conditions: z.array(z.looseObject({ type: z.string(), status: z.string(), reason: z.string().optional(), message: z.string().optional() })).optional(),
  initContainerStatuses: z.array(ContainerStatus).optional(),
  containerStatuses: z.array(ContainerStatus).optional(),
});
/** The slice of a pod's `.status` the readiness wait reads. */
export type PodStatusView = z.infer<typeof PodStatusView>;

/** Objects as kubectl prints them; `List`s are flattened by `KubectlClient.create`. */
const PrintedObject = z.looseObject({
  apiVersion: z.string(),
  kind: z.string(),
  metadata: z.looseObject({ name: z.string(), labels: z.record(z.string(), z.string()).default({}) }).optional(),
  items: z.array(z.unknown()).optional(),
});

/** The cluster operations the provider needs; `KubectlClient` in production, a fake in tests. */
export interface KubeClient {
  /** Creates the objects in order, in the client's namespace; returns them as the API server stored them. */
  create(objects: KubeObject[]): Promise<KubeObject[]>;
  /** The pod's status; null when it does not exist. */
  getPod(name: string): Promise<PodStatusView | null>;
  logs(pod: string, container: string, tail: number): Promise<string>;
  /** Deletes every object of `kinds` matching the label selector and waits until they are gone. */
  deleteByLabel(kinds: readonly string[], selector: string): Promise<void>;
  exec(pod: string, container: string, argv: string[]): SandboxProcess;
}

/** What the renderers need besides the run spec. */
export interface KubeEnv {
  runnerId: string;
  dataDir: string;
  ports: { mcp: number; gateway: number };
  k8s: KubernetesSandboxConfig;
  egressResources: Resources;
  /** The sandbox's uid/gid (the runner's). */
  uid: number;
  gid: number;
}

type Role = "sandbox" | "egress";

/** Stable DNS-safe name suffix for a runner (runner ids are label values, which allow uppercase and `_`). */
const runnerTag = (runnerId: string) => createHash("sha256").update(runnerId).digest("hex").slice(0, 8);

const objectName = (env: Pick<KubeEnv, "runnerId">, runId: string, role: Role) =>
  `${role === "sandbox" ? "orch-run" : "orch-egress"}-${runId.toLowerCase()}-${runnerTag(env.runnerId)}`;

/** Per-runner home on the shared PVC; a retry on another runner must not replace a live attempt's home. */
const homeName = (runnerId: string) => `home-${runnerId}`;

/** Labels for one of a run's objects; pods are selected by runner + run + role. */
function labels(env: KubeEnv, runId: string, role: Role): Record<string, string> {
  return { "orch.runner": env.runnerId, "orch.run": runId, "orch.role": role, "app.kubernetes.io/managed-by": "orch-runner" };
}

const podSelector = (env: Pick<KubeEnv, "runnerId">, runId: string, role: Role) => ({
  matchLabels: { "orch.runner": env.runnerId, "orch.run": runId, "orch.role": role },
});
const CONTAINER_SECURITY: ContainerManifest["securityContext"] = { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } };

/** Requests = limits: a pod reserves exactly what it may use. */
function containerResources({ cpus, memoryMb }: Resources): NonNullable<ContainerManifest["resources"]> {
  const quantities = { cpu: String(cpus), memory: `${memoryMb}Mi` };
  return { requests: quantities, limits: quantities };
}

/** Pod-level fields both pods share. */
function podBase(env: KubeEnv): Omit<PodManifest["spec"], "securityContext" | "containers" | "volumes"> {
  const { nodeSelector, tolerations, imagePullSecrets } = env.k8s;
  return {
    restartPolicy: "Never",
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    // tini (sandbox PID 1) forwards SIGTERM and exits with `sleep`, but in images without tini PID 1 is `sleep`, which
    // ignores SIGTERM: the default 30 s grace would stall every `delete --wait`.
    terminationGracePeriodSeconds: 1,
    ...(Object.keys(nodeSelector).length ? { nodeSelector } : {}),
    ...(tolerations.length ? { tolerations } : {}),
    ...(imagePullSecrets.length ? { imagePullSecrets: imagePullSecrets.map((name) => ({ name })) } : {}),
  };
}

/** The run's two NetworkPolicies (sandbox, egress); `runnerIps` are `sandboxHost`'s addresses. */
export function renderNetworkPolicies(spec: Pick<CreateSandbox, "runId" | "network">, env: KubeEnv, runnerIps: string[]): NetworkPolicyManifest[] {
  const { runId, network } = spec;
  const tcp = (port: number): PolicyPort => ({ protocol: "TCP", port });
  const sandbox: NetworkPolicyManifest = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: objectName(env, runId, "sandbox"), labels: labels(env, runId, "sandbox") },
    spec: {
      podSelector: podSelector(env, runId, "sandbox"),
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      // Policies apply after the Service's DNAT, so the egress pod's selector covers the proxy's ClusterIP.
      egress: [{ to: [{ podSelector: podSelector(env, runId, "egress") }], ports: [tcp(PROXY_PORT)] }],
    },
  };
  const egressRules: NetworkPolicyManifest["spec"]["egress"] = [
    {
      to: [
        ...runnerIps.map((ip) => ({ ipBlock: { cidr: `${ip}/${isIP(ip) === 6 ? 128 : 32}` } })),
        ...(env.k8s.runnerPodLabels ? [{ podSelector: { matchLabels: env.k8s.runnerPodLabels } }] : []),
      ],
      ports: [tcp(env.ports.mcp), tcp(env.ports.gateway)],
    },
    // Squid resolves allowlisted domains (and a named sandboxHost) itself.
    { ports: [{ protocol: "UDP", port: 53 }, tcp(53)] },
  ];
  if (network.mode === "open" || (network.mode === "allowlist" && network.allow.length > 0)) {
    egressRules.push({
      to: [
        { ipBlock: { cidr: "0.0.0.0/0", except: ["169.254.0.0/16"] } },
        { ipBlock: { cidr: "::/0", except: ["fe80::/10"] } },
      ],
      ports: [tcp(80), tcp(443)],
    });
  }
  const egress: NetworkPolicyManifest = {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: objectName(env, runId, "egress"), labels: labels(env, runId, "egress") },
    spec: {
      podSelector: podSelector(env, runId, "egress"),
      policyTypes: ["Ingress", "Egress"],
      ingress: [{ from: [{ podSelector: podSelector(env, runId, "sandbox") }], ports: [tcp(PROXY_PORT)] }],
      egress: egressRules,
    },
  };
  return [sandbox, egress];
}

/** The egress proxy: squid.conf Secret, squid pod, and the ClusterIP Service the sandbox's proxy URL points at. */
export function renderEgressObjects(
  spec: Pick<CreateSandbox, "runId" | "network">,
  env: KubeEnv,
): { secret: SecretManifest; pod: PodManifest; service: ServiceManifest } {
  const { runId } = spec;
  const name = objectName(env, runId, "egress");
  const meta = { name, labels: labels(env, runId, "egress") };
  return {
    secret: {
      apiVersion: "v1",
      kind: "Secret",
      metadata: meta,
      type: "Opaque",
      immutable: true,
      stringData: { "orch.conf": renderSquidConf(spec.network, env.ports, env.k8s.sandboxHost) },
    },
    pod: {
      apiVersion: "v1",
      kind: "Pod",
      metadata: meta,
      spec: {
        ...podBase(env),
        // No runtimeClassName: docker applies `dockerRuntime` to the run container only. Docker's
        // `net.ipv6.conf.all.disable_ipv6` sysctl is not set either (not a safe sysctl under the restricted
        // profile); it only mattered for docker's dual-stack host-gateway, while here the acl names the runner itself.
        securityContext: { runAsNonRoot: true, runAsUser: EGRESS_UID, runAsGroup: EGRESS_GID, seccompProfile: { type: "RuntimeDefault" } },
        containers: [
          {
            name: EGRESS_CONTAINER,
            image: env.k8s.egressImage,
            ports: [{ containerPort: PROXY_PORT, protocol: "TCP" }],
            readinessProbe: { tcpSocket: { port: PROXY_PORT }, periodSeconds: 1 },
            resources: containerResources(env.egressResources),
            securityContext: CONTAINER_SECURITY,
            volumeMounts: [{ name: "conf", mountPath: "/etc/squid/orch.conf", subPath: "orch.conf", readOnly: true }],
          },
        ],
        volumes: [{ name: "conf", secret: { secretName: name, defaultMode: 0o444 } }],
      },
    },
    service: {
      apiVersion: "v1",
      kind: "Service",
      metadata: meta,
      spec: {
        type: "ClusterIP",
        selector: podSelector(env, runId, "egress").matchLabels,
        ports: [{ name: "proxy", protocol: "TCP", port: PROXY_PORT, targetPort: PROXY_PORT }],
      },
    },
  };
}

/** The sandbox: its env Secret and pod. `proxyHost` is the egress Service's ClusterIP; `mounts` come from `mountToSubPath`. */
export function renderSandboxObjects(
  spec: Pick<CreateSandbox, "runId" | "image" | "env" | "cpus" | "memoryMb">,
  env: KubeEnv,
  ctx: { proxyHost: string; mounts: VolumeMount[] },
): { secret: SecretManifest; pod: PodManifest } {
  const { runId } = spec;
  const name = objectName(env, runId, "sandbox");
  const meta = { name, labels: labels(env, runId, "sandbox") };
  const proxy = hostUrl(ctx.proxyHost, PROXY_PORT);
  const resources = containerResources(spec);
  const { runtimeClassName, nodeName, dataClaim } = env.k8s;
  const home = join("runs", runId, homeName(env.runnerId));
  const image = spec.image === DEFAULT_SANDBOX_IMAGE ? env.k8s.sandboxImage : spec.image;
  return {
    secret: { apiVersion: "v1", kind: "Secret", metadata: meta, type: "Opaque", immutable: true, stringData: { ...spec.env } },
    pod: {
      apiVersion: "v1",
      kind: "Pod",
      metadata: meta,
      spec: {
        ...podBase(env),
        // No fsGroup: kubelet would chown the whole data PVC recursively. The runner's uid owns everything mounted.
        securityContext: { runAsNonRoot: true, runAsUser: env.uid, runAsGroup: env.gid, seccompProfile: { type: "RuntimeDefault" } },
        // Docker's `--pids-limit 1024` has no per-pod field; the kubelet's `podPidsLimit` covers it.
        containers: [
          {
            name: SANDBOX_CONTAINER,
            image,
            // `args`, not `command`: the image ENTRYPOINT is `orch-guard` (syscall filter, also for PID 1) running
            // `orch-entry`, which prepares $HOME, then execs this under tini.
            args: ["sleep", "infinity"],
            envFrom: [{ secretRef: { name } }],
            env: [
              { name: "HOME", value: "/home/agent" },
              ...["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map((n) => ({ name: n, value: proxy })),
              { name: "NO_PROXY", value: "" },
              { name: "no_proxy", value: "" },
            ],
            resources,
            securityContext: CONTAINER_SECURITY,
            volumeMounts: [
              // The runner creates these subPaths before the pod starts (kubelet would make them root-owned), so
              // $HOME and the config dir are writable by the runner's uid. Disk-backed, like docker's home volume.
              { name: "data", mountPath: "/home/agent", subPath: home },
              { name: "tmp", mountPath: "/tmp" },
              { name: "data", mountPath: "/orch/config", subPath: join("runs", runId, "config"), readOnly: true },
              ...ctx.mounts,
            ],
          },
        ],
        // Docker's named home volume starts as a copy of the image's /home/agent; an empty PVC subPath would hide
        // it. Seed the fresh home first, from the image, without mounting over its own source directory.
        initContainers: [
          {
            name: INIT_HOME_CONTAINER,
            image,
            command: ["sh", "-c", "cp -R /home/agent/. /mnt/orch-home/"],
            resources,
            securityContext: CONTAINER_SECURITY,
            volumeMounts: [{ name: "data", mountPath: "/mnt/orch-home", subPath: home }],
          },
        ],
        volumes: [
          { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "2Gi" } },
          { name: "data", persistentVolumeClaim: { claimName: dataClaim } },
        ],
        ...(runtimeClassName ? { runtimeClassName } : {}),
        ...(nodeName
          ? {
              affinity: {
                nodeAffinity: {
                  requiredDuringSchedulingIgnoredDuringExecution: {
                    nodeSelectorTerms: [{ matchFields: [{ key: "metadata.name", operator: "In", values: [nodeName] }] }],
                  },
                },
              },
            }
          : {}),
      },
    },
  };
}

/**
 * Maps a bind mount onto a subPath of the data PVC (mounted at `dataDir` in the runner pod). The source is
 * realpath'd first, so a symlink cannot reach outside the claim (kubelet also refuses symlinked subPaths). Sources
 * outside `dataDir` cannot be mounted: optional ones are skipped with a run-log line, any other fails the run.
 */
export async function mountToSubPath(m: Mount, env: Pick<KubeEnv, "dataDir" | "k8s">, log: (text: string) => void): Promise<VolumeMount | null> {
  const outside = (rel: string) => rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  const real = await realpath(m.hostPath);
  const rel = relative(env.dataDir, real);
  if (outside(rel)) {
    if (m.optional) {
      const text = `Skipping ${m.containerPath}: ${m.hostPath} is outside the runner dataDir ${env.dataDir}; put HOME under dataDir to provide it`;
      log(text);
      console.warn(`[sandbox] ${text}`);
      return null;
    }
    // Named under dataDir but resolving elsewhere: usually a runner-owned dir symlinked off the claim.
    if (!outside(relative(env.dataDir, m.hostPath))) {
      throw new Error(
        `Mount source ${m.hostPath} resolves to ${real}, outside the runner dataDir ${env.dataDir}: the kubernetes provider mounts ` +
          `only from the data PVC (${env.k8s.dataClaim}), so ${RUNNER_OWNED_DIRS.join(", ")} under dataDir must be real directories on it, not symlinks`,
      );
    }
    throw new Error(
      `Mount source ${m.hostPath} is outside the runner dataDir ${env.dataDir}: the kubernetes provider mounts only from ` +
        `the data PVC (${env.k8s.dataClaim}); put allowedRoots and skillDirs under dataDir`,
    );
  }
  return { name: "data", mountPath: m.containerPath, ...(rel ? { subPath: rel } : {}), ...(m.readonly ? { readOnly: true } : {}) };
}

export interface KubernetesProviderOptions {
  /** Resolves a named `sandboxHost` to its addresses (default: `dns.lookup` all). */
  lookup?: (host: string) => Promise<string[]>;
  uid?: number;
  gid?: number;
  readyTimeoutMs?: number;
  pollMs?: number;
  guardProbe?: Partial<GuardProbeLimits>;
}

export class KubernetesSandboxProvider implements SandboxProvider {
  readonly id = "kubernetes" as const;
  readonly sandboxHost: string;
  private readonly env: KubeEnv;
  private readonly lookup: (host: string) => Promise<string[]>;
  private readonly readyTimeoutMs: number;
  private readonly pollMs: number;
  private readonly guardProbe: Partial<GuardProbeLimits> | undefined;

  constructor(
    config: RunnerConfig,
    private readonly client: KubeClient,
    opts: KubernetesProviderOptions = {},
  ) {
    if (config.sandbox.provider !== "kubernetes") throw new Error('KubernetesSandboxProvider needs sandbox.provider "kubernetes"');
    const uid = opts.uid ?? process.getuid?.() ?? 1000;
    const gid = opts.gid ?? process.getgid?.() ?? 1000;
    // Sandboxes run as the runner's uid (they share its files on the PVC); the restricted profile forbids root.
    if (uid === 0) throw new Error("The kubernetes sandbox provider runs sandboxes as the runner's uid; run the runner as a non-root user");
    this.env = {
      runnerId: config.runnerId,
      dataDir: config.dataDir,
      ports: config.ports,
      k8s: config.sandbox.kubernetes,
      egressResources: config.sandbox.resources.egress,
      uid,
      gid,
    };
    this.sandboxHost = config.sandbox.kubernetes.sandboxHost;
    this.lookup = opts.lookup ?? (async (host) => (await lookup(host, { all: true })).map((a) => a.address));
    this.readyTimeoutMs = opts.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.guardProbe = opts.guardProbe;
  }

  /** Removes every object and runner-owned home a previous runner process (same runner id) left behind. */
  async reap(): Promise<void> {
    try {
      await this.client.deleteByLabel(RUN_OBJECT_KINDS, `orch.runner=${this.env.runnerId}`);
      const runsDir = join(this.env.dataDir, "runs");
      const entries = await readdir(runsDir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [];
        throw err;
      });
      const home = homeName(this.env.runnerId);
      await Promise.all(
        entries.filter((entry) => entry.isDirectory()).map((entry) => rm(join(runsDir, entry.name, home), { recursive: true, force: true })),
      );
    } catch (err) {
      console.warn(`[main] kubernetes cleanup failed, continuing: ${(err as Error).message}`);
    }
  }

  async create(spec: CreateSandbox): Promise<Sandbox> {
    const { runId } = spec;
    const names = { run: objectName(this.env, runId, "sandbox"), egress: objectName(this.env, runId, "egress") };
    const runDir = join(this.env.dataDir, "runs", runId);
    const configDir = join(runDir, "config");
    const homeDir = join(runDir, homeName(this.env.runnerId));
    const sandbox = new KubernetesSandbox(
      this.client,
      names.run,
      `orch.runner=${this.env.runnerId},orch.run=${runId}`,
      configDir,
      homeDir,
    );
    try {
      // Before any object exists: a mount the PVC cannot provide fails the run without starting pods.
      const mounts: VolumeMount[] = [];
      for (const m of sortMountsByDepth(spec.mounts)) {
        const vm = await mountToSubPath(m, this.env, spec.log);
        if (vm) mounts.push(vm);
      }
      const host = this.sandboxHost;
      const runnerIps = isIP(host) ? [host] : [...new Set(await this.lookup(host))];
      if (!runnerIps.length) throw new Error(`sandboxHost ${host} resolved to no address`);
      const unusable = runnerIps.filter(isUnusableRunnerIp);
      if (unusable.length) {
        throw new Error(`sandboxHost ${host} resolves to unusable address(es) ${unusable.join(", ")}: egress pods cannot reach loopback or unspecified addresses`);
      }
      // These subPaths must exist before the pod starts (kubelet would create them root-owned). Home is fresh per
      // attempt and runner, like docker's per-sandbox home volume; the rest of runDir (sessions, snapshots) survives retries.
      await rm(homeDir, { recursive: true, force: true });
      await mkdir(homeDir, { recursive: true });
      await writeConfigFiles(configDir, spec.files);
      await this.client.create(renderNetworkPolicies(spec, this.env, runnerIps));
      const egress = renderEgressObjects(spec, this.env);
      const created = await this.client.create([egress.secret, egress.pod, egress.service]);
      const service = created.find((o) => o.kind === "Service" && o.metadata.name === names.egress);
      const clusterIP = z.looseObject({ clusterIP: z.string() }).safeParse(service?.spec).data?.clusterIP;
      if (!clusterIP || !isIP(clusterIP)) throw new Error(`Service ${names.egress} got no cluster IP`);
      await this.waitPod(names.egress, EGRESS_CONTAINER, `egress proxy ${names.egress}`, async (status) =>
        Boolean(status.conditions?.some((c) => c.type === "Ready" && c.status === "True")),
      );

      const run = renderSandboxObjects(spec, this.env, { proxyHost: clusterIP, mounts });
      await this.client.create([run.secret, run.pod]);
      // The image entrypoint prepares $HOME, then execs the args under tini; wait until PID 1 is tini running `sleep`
      // (or `sleep` itself in images without tini), checked through the same cd wrapper as run commands so this also
      // proves exec works.
      await this.waitPod(
        names.run,
        SANDBOX_CONTAINER,
        `sandbox ${names.run}`,
        async (status) => {
          if (!status.containerStatuses?.find((c) => c.name === SANDBOX_CONTAINER)?.state?.running) return false;
          const { stdout, code } = await capture(sandbox.exec(["cat", "/proc/1/cmdline"], "/"));
          return code === 0 && isSandboxReady(stdout);
        },
        HOME_HINT,
      );
      sandbox.guard = await probeGuard(sandbox, spec.log, this.guardProbe);
      return sandbox;
    } catch (err) {
      await sandbox.destroy().catch(() => {});
      throw err;
    }
  }

  /**
   * Polls the pod until `ready`. Fails at once on waiting reasons that never clear (image pulls, bad config) and
   * on a container that exited (with its last log lines); a timeout while Pending carries the scheduler's message.
   */
  private async waitPod(name: string, container: string, what: string, ready: (status: PodStatusView) => Promise<boolean>, hint?: string): Promise<void> {
    const seen: { last?: PodStatusView } = {};
    try {
      await waitFor(
        what,
        async () => {
          const status = await this.client.getPod(name);
          if (!status) return false;
          seen.last = status;
          const states = [
            ...(status.initContainerStatuses ?? []).map((c) => ({ ...c, init: true })),
            ...(status.containerStatuses ?? []).map((c) => ({ ...c, init: false })),
          ];
          for (const c of states) {
            const waiting = c.state?.waiting;
            if (waiting?.reason && FAIL_FAST_REASONS[waiting.reason]) {
              throw new Error(`${what} ${c.init ? "init " : ""}cannot start: ${waiting.reason}${waiting.message ? `: ${waiting.message}` : ""}`);
            }
            const terminated = c.state?.terminated;
            // Init containers terminate with 0 on success; only a failed init (or any terminated main
            // container) means the sandbox will never become ready.
            if ((c.init && terminated && terminated.exitCode === 0) || (!terminated && status.phase !== "Failed")) continue;
            const exitCode = terminated?.exitCode;
            const output = (await this.client.logs(name, c.name, 20)).trim();
            throw new Error(
              `${what} ${c.init ? "init " : ""}exited${exitCode === undefined ? "" : ` with code ${exitCode}`} before it was ready` +
                `${output ? `: ${output.slice(-1000)}` : ""}${hint ? `. ${hint}` : ""}`,
            );
          }
          return await ready(status);
        },
        this.readyTimeoutMs,
        this.pollMs,
      );
    } catch (err) {
      if (!(err instanceof WaitTimeoutError) || seen.last?.phase !== "Pending") throw err;
      const scheduled = seen.last.conditions?.find((c) => c.type === "PodScheduled" && c.status === "False");
      throw new Error(`${err.message}: pod still Pending${scheduled?.message ? ` (${scheduled.message})` : ""}`);
    }
  }
}

class KubernetesSandbox implements Sandbox {
  /** Argv prefix of every exec (`probeGuard`); set before `create()` hands the sandbox out. */
  guard: string[] = [];
  private destroyed: Promise<void> | null = null;

  constructor(
    private readonly client: KubeClient,
    private readonly pod: string,
    private readonly selector: string,
    private readonly configDir: string,
    private readonly homeDir: string,
  ) {}

  exec(argv: string[], cwd: string): SandboxProcess {
    // `/bin/sh` by absolute path: the guard resolves a bare `sh` with execvp on the image's `PATH`, which starts
    // in the agent's own `~/.local/bin`, so a planted `sh` would wrap this cd step. The command it then execs is
    // `argv` as given: a caller's bare `sh`/`bash` as `argv[0]` is still resolved on that PATH.
    return this.client.exec(this.pod, SANDBOX_CONTAINER, [...this.guard, "/bin/sh", "-c", EXEC_CD, "orch-exec", cwd, ...argv]);
  }

  /** The config dir is a directory subPath, so the temp+rename in `writeConfigFiles` is atomic in the pod too. */
  writeFiles(files: SandboxFile[]): Promise<void> {
    return writeConfigFiles(this.configDir, files);
  }

  destroy(): Promise<void> {
    this.destroyed ??= (async () => {
      // `--wait` (in deleteByLabel): a retry reusing the run id must not hit AlreadyExists.
      try {
        await this.client.deleteByLabel(RUN_OBJECT_KINDS, this.selector);
      } catch (err) {
        console.error(`[sandbox] kubectl delete failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        await rm(this.homeDir, { recursive: true, force: true });
      } catch (err) {
        console.error(`[sandbox] removing home failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    return this.destroyed;
  }
}

export interface SpawnedProcess {
  stdin: { write(chunk: string | Uint8Array): unknown; flush(): unknown; end(): unknown };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}
export type Spawn = (argv: string[]) => SpawnedProcess;

const bunSpawn: Spawn = (argv) => Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });

/** Splits concatenated JSON documents (`kubectl create -o json` prints one per object). */
function parseJsonStream(text: string): unknown[] {
  const docs: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      if (depth++ === 0) start = i;
    } else if ((ch === "}" || ch === "]") && --depth === 0) {
      docs.push(JSON.parse(text.slice(start, i + 1)));
    }
  }
  return docs;
}

/**
 * `KubeClient` over the kubectl CLI. With no kubeconfig, kubectl uses the pod's service-account credentials. Needs
 * kubectl ≥ 1.30 against an API server ≥ 1.30: exec then runs over WebSocket, which forwards stdin EOF.
 */
export class KubectlClient implements KubeClient {
  constructor(
    private readonly namespace: string,
    private readonly spawn: Spawn = bunSpawn,
  ) {}

  private async run(args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = this.spawn(["kubectl", ...args]);
    if (input !== undefined) proc.stdin.write(input);
    await proc.stdin.end();
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  }

  private async ok(args: string[], input?: string): Promise<string> {
    const res = await this.run(args, input);
    if (res.code !== 0) throw new Error(`kubectl ${args[0]} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    return res.stdout;
  }

  async create(objects: KubeObject[]): Promise<KubeObject[]> {
    // Manifests go on stdin: Secrets hold the run's token, which must stay out of argv.
    const out = await this.ok(["create", "-n", this.namespace, "-o", "json", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: objects }));
    const printed: KubeObject[] = [];
    const collect = (doc: unknown) => {
      const o = PrintedObject.parse(doc);
      if (o.kind === "List") o.items?.forEach(collect);
      else if (o.metadata) printed.push({ ...o, metadata: o.metadata });
    };
    parseJsonStream(out).forEach(collect);
    return printed;
  }

  async getPod(name: string): Promise<PodStatusView | null> {
    const out = await this.ok(["get", "pod", name, "-n", this.namespace, "-o", "json", "--ignore-not-found"]);
    if (!out.trim()) return null;
    return z.object({ status: PodStatusView.default({}) }).parse(JSON.parse(out)).status;
  }

  async logs(pod: string, container: string, tail: number): Promise<string> {
    const res = await this.run(["logs", pod, "-n", this.namespace, "-c", container, `--tail=${tail}`]);
    return res.code === 0 ? res.stdout : "";
  }

  async deleteByLabel(kinds: readonly string[], selector: string): Promise<void> {
    await this.ok(["delete", kinds.join(","), "-n", this.namespace, "-l", selector, "--ignore-not-found", "--wait", "--grace-period=1"]);
  }

  exec(pod: string, container: string, argv: string[]): SandboxProcess {
    // The remote exit code becomes kubectl's exit code.
    const proc = this.spawn(["kubectl", "exec", "-i", "-n", this.namespace, pod, "-c", container, "--", ...argv]);
    return { stdin: sinkToWritable(proc.stdin), stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
  }
}
