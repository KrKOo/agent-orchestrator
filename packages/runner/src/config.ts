import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_SANDBOX_IMAGE } from "@orch/protocol";
import { z } from "zod";
import { RawSandboxResources, type SandboxResources } from "./resources";
import { EGRESS_IMAGE } from "./sandbox/docker";

export interface Toleration {
  key?: string;
  operator?: "Exists" | "Equal";
  value?: string;
  effect?: "NoSchedule" | "PreferNoSchedule" | "NoExecute";
  tolerationSeconds?: number;
}

export interface KubernetesSandboxConfig {
  namespace: string;
  /** PVC holding `dataDir`; it is mounted at `dataDir` in the runner pod, and sandboxes mount subPaths of it. */
  dataClaim: string;
  /** Hostname/IP sandboxes (through their egress pod) use to reach the runner's MCP and gateway ports. */
  sandboxHost: string;
  /** The runner pod's node (`NODE_NAME`); sandbox pods are pinned to it. Unset: no pinning (RWX claim). */
  nodeName?: string;
  runtimeClassName?: string;
  imagePullSecrets: string[];
  egressImage: string;
  /** Pulled for runs whose flow keeps `DEFAULT_SANDBOX_IMAGE`, a name the cluster usually cannot pull. */
  sandboxImage: string;
  nodeSelector: Record<string, string>;
  tolerations: Toleration[];
  /**
   * Labels of the runner pod, added to the egress policy as a `podSelector` peer next to `sandboxHost`'s ipBlocks:
   * whether an ipBlock matches pod IPs is up to the CNI (Cilium and GKE Dataplane V2: never). Matches only when the
   * runner runs in `namespace`. Unset: ipBlocks only.
   */
  runnerPodLabels?: Record<string, string>;
}

export type SandboxConfig = { resources: SandboxResources } & (
  | { provider: "docker" }
  | { provider: "kubernetes"; kubernetes: KubernetesSandboxConfig }
);

/** Stable suffix for names of what belongs to one runner: file-name and DNS safe whatever the id, of fixed length. */
export const runnerTag = (runnerId: string): string => createHash("sha256").update(runnerId).digest("hex").slice(0, 8);

export interface RunnerConfig {
  serverUrl: string;
  token: string;
  runnerId: string;
  labels: string[];
  maxConcurrentJobs: number;
  /**
   * Manager (task) runs at once; separate from `maxConcurrentJobs`, because a manager waits on its
   * child runs for its whole life and would deadlock on a one-slot runner if it shared the cap.
   */
  maxManagers: number;
  /** Assistant runs (the users' chats) at once; separate from both, so that no job or task blocks a chat. */
  maxAssistants: number;
  /** Absolute, realpath'd at load; missing roots and roots inside a runner-owned dir (`RUNNER_OWNED_DIRS`) are dropped with a warning. */
  allowedRoots: string[];
  acceptUntrusted: boolean;
  /** Absolute, `~` expanded, created at load. */
  dataDir: string;
  /** Absolute, `~` expanded. */
  skillDirs: string[];
  /** Absolute, `~` expanded. */
  commandDirs: string[];
  ports: { mcp: number; broker: number; gateway: number };
  hostBind: string;
  /** Docker provider only (`--runtime`). */
  dockerRuntime?: string;
  git: { authorName?: string; authorEmail?: string };
  sandbox: SandboxConfig;
}

export const DEFAULT_CONFIG_PATH = "~/.agent-orchestrator/runner.json";

const Port = z.number().int().min(1).max(65535);

const RawToleration = z.strictObject({
  key: z.string().optional(),
  operator: z.enum(["Exists", "Equal"]).optional(),
  value: z.string().optional(),
  effect: z.enum(["NoSchedule", "PreferNoSchedule", "NoExecute"]).optional(),
  tolerationSeconds: z.number().int().optional(),
});

const RawKubernetes = z.object({
  namespace: z.string().min(1).optional(),
  dataClaim: z.string().min(1).default("orch-runner-data"),
  sandboxHost: z.string().min(1).optional(),
  runtimeClassName: z.string().min(1).optional(),
  imagePullSecrets: z.array(z.string().min(1)).default([]),
  egressImage: z.string().min(1).default(EGRESS_IMAGE),
  sandboxImage: z.string().min(1).default(DEFAULT_SANDBOX_IMAGE),
  nodeSelector: z.record(z.string(), z.string()).default({}),
  tolerations: z.array(RawToleration).default([]),
  // Empty would select every pod in the namespace (other runners' MCP and gateway ports included).
  runnerPodLabels: z
    .record(z.string(), z.string())
    .refine((labels) => Object.keys(labels).length > 0, "runnerPodLabels must not be empty: it would select every pod")
    .optional(),
});
export type RawKubernetesConfig = z.infer<typeof RawKubernetes>;

const RawConfig = z.object({
  serverUrl: z.string().url().default("ws://127.0.0.1:7800/runner/ws"),
  token: z.string().min(1).optional(),
  runnerId: z.string().min(1),
  labels: z.array(z.string()).default([]),
  maxConcurrentJobs: z.number().int().min(1).default(2),
  maxManagers: z.number().int().min(0).default(1),
  maxAssistants: z.number().int().min(0).default(2),
  allowedRoots: z.array(z.string()).default([]),
  acceptUntrusted: z.boolean().default(false),
  dataDir: z.string().default("~/.agent-orchestrator/runner"),
  skillDirs: z.array(z.string()).default(["~/.omp/agent/skills", "~/.claude/skills"]),
  commandDirs: z.array(z.string()).default(["~/.omp/agent/commands", "~/.claude/commands"]),
  ports: z
    .object({ mcp: Port.default(7802), broker: Port.default(7803), gateway: Port.default(7804) })
    .default({ mcp: 7802, broker: 7803, gateway: 7804 }),
  hostBind: z.string().min(1).default("127.0.0.1"),
  dockerRuntime: z.string().min(1).optional(),
  git: z.object({ authorName: z.string().optional(), authorEmail: z.string().optional() }).default({}),
  sandbox: z
    .object({
      provider: z.enum(["docker", "kubernetes"]).default("docker"),
      resources: RawSandboxResources,
      kubernetes: RawKubernetes.optional(),
    })
    .prefault({}),
});

/** Expands a leading `~` and resolves to an absolute path. */
export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return resolve(p);
}

/** Where a pod's service-account namespace is mounted. */
const SA_NAMESPACE_FILE = "/var/run/secrets/kubernetes.io/serviceaccount/namespace";

function readServiceAccountNamespace(): string | undefined {
  try {
    return readFileSync(SA_NAMESPACE_FILE, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface ConfigEnv {
  env: Record<string, string | undefined>;
  /** The namespace the runner pod runs in; undefined outside a cluster. */
  readNamespace: () => string | undefined;
}

const DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$/i;
const LABEL_VALUE_RE = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/**
 * Fills the kubernetes block's environment defaults: the namespace from the service account, `sandboxHost` from
 * `POD_IP`, `nodeName` from `NODE_NAME`. `sandboxHost` lands in squid.conf and the sandbox's URLs, so it must be an
 * IP literal or a DNS name.
 */
export function resolveKubernetesConfig(raw: RawKubernetesConfig, { env, readNamespace }: ConfigEnv): KubernetesSandboxConfig {
  const namespace = raw.namespace ?? readNamespace();
  if (!namespace) {
    throw new Error("sandbox.kubernetes.namespace is not set and the service-account namespace file is missing");
  }
  if (namespace.length > 63 || !DNS_LABEL_RE.test(namespace)) throw new Error(`sandbox.kubernetes.namespace ${JSON.stringify(namespace)} is not a valid namespace`);
  const sandboxHost = raw.sandboxHost ?? env.POD_IP;
  if (!sandboxHost) {
    throw new Error("sandbox.kubernetes.sandboxHost is not set and POD_IP is empty; expose status.podIP as POD_IP via the downward API");
  }
  if (!isIP(sandboxHost) && !HOSTNAME_RE.test(sandboxHost)) {
    throw new Error(`sandbox.kubernetes.sandboxHost ${JSON.stringify(sandboxHost)} is neither an IP address nor a DNS name`);
  }
  if (sandboxHost === "localhost") {
    throw new Error("sandbox.kubernetes.sandboxHost must not be localhost; egress pods cannot reach the runner through it");
  }
  if (isUnusableRunnerIp(sandboxHost)) {
    throw new Error(
      `sandbox.kubernetes.sandboxHost ${JSON.stringify(sandboxHost)} is a loopback or unspecified address; egress pods cannot reach the runner through it`,
    );
  }
  const nodeName = env.NODE_NAME || undefined;
  return {
    namespace,
    dataClaim: raw.dataClaim,
    sandboxHost,
    ...(nodeName ? { nodeName } : {}),
    ...(raw.runtimeClassName ? { runtimeClassName: raw.runtimeClassName } : {}),
    imagePullSecrets: raw.imagePullSecrets,
    egressImage: raw.egressImage,
    sandboxImage: raw.sandboxImage,
    nodeSelector: raw.nodeSelector,
    tolerations: raw.tolerations,
    ...(raw.runnerPodLabels ? { runnerPodLabels: raw.runnerPodLabels } : {}),
  };
}

/** True when `p` is `dir` or lies below it (both absolute, normalized). */
function isWithin(p: string, dir: string): boolean {
  const rel = relative(dir, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The dataDir subdirectories the runner itself owns: shared bare repo caches, run repos and worktrees, run dirs (with
 * host-only push records), PR checkouts. A workspace there would hand one run's sandbox another run's state, or let it
 * poison a cache every later run of that repository mounts.
 */
export const RUNNER_OWNED_DIRS = ["repos", "worktrees", "runs", "checkouts"] as const;

export interface OwnedDirOverlap {
  /** Absolute path of the owned dir (its realpath when that is where the overlap is). */
  dir: string;
  /** `p` lies in the owned dir (true) or contains it (false). */
  inside: boolean;
}

/**
 * Where the realpathed `p` overlaps a runner-owned dir of the realpathed `dataDir`, if anywhere. Owned dirs that exist
 * are compared by their realpath too, so a symlinked owned dir is still caught.
 */
export function ownedDirOverlap(p: string, dataDir: string): OwnedDirOverlap | undefined {
  for (const name of RUNNER_OWNED_DIRS) {
    const dir = join(dataDir, name);
    const real = existsSync(dir) ? realpathSync(dir) : dir;
    for (const d of real === dir ? [dir] : [dir, real]) {
      if (isWithin(p, d)) return { dir: d, inside: true };
      if (isWithin(d, p)) return { dir: d, inside: false };
    }
  }
  return undefined;
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");
const UNSPECIFIED = new BlockList();
UNSPECIFIED.addAddress("0.0.0.0", "ipv4");
UNSPECIFIED.addAddress("::", "ipv6");

/** Loopback or unspecified IP literal: an egress pod cannot use it to reach the runner. */
export function isUnusableRunnerIp(host: string): boolean {
  const family = isIP(host);
  if (family === 4) return LOOPBACK.check(host, "ipv4") || UNSPECIFIED.check(host, "ipv4");
  if (family === 6) return LOOPBACK.check(host, "ipv6") || UNSPECIFIED.check(host, "ipv6");
  return false;
}

/** Loopback host names and IP literals, including non-canonical IPv6 spellings. */
function isLoopback(host: string): boolean {
  if (host === "localhost") return true;
  const family = isIP(host);
  return family === 4 ? LOOPBACK.check(host, "ipv4") : family === 6 ? LOOPBACK.check(host, "ipv6") : false;
}

export async function loadConfig(
  path?: string,
  configEnv: ConfigEnv = { env: process.env, readNamespace: readServiceAccountNamespace },
): Promise<RunnerConfig> {
  const configPath = expandHome(path ?? process.env.ORCH_RUNNER_CONFIG ?? DEFAULT_CONFIG_PATH);
  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    throw new Error(
      `Runner config not found at ${configPath}. Create it (or set ORCH_RUNNER_CONFIG) with at least ` +
        `{"token": "<from: bun packages/server/src/main.ts runner-token create --name <n>>", "runnerId": "<runner id>", ` +
        `"allowedRoots": ["/abs/path"]} (the token may come from ORCH_RUNNER_TOKEN instead).`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(await file.text());
  } catch (err) {
    throw new Error(`Runner config ${configPath} is not valid JSON: ${(err as Error).message}`);
  }
  // The env var wins, so a Kubernetes Secret can supply the token while the config file stays a plain ConfigMap. It
  // replaces the file's value before validation, so an empty or placeholder `token` there does not block it.
  const envToken = configEnv.env.ORCH_RUNNER_TOKEN;
  const parsed = RawConfig.safeParse(envToken && typeof json === "object" && json !== null ? { ...json, token: envToken } : json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
    throw new Error(`Invalid runner config ${configPath}: ${issues}`);
  }
  const raw = parsed.data;
  const token = raw.token;
  if (!token) throw new Error(`Invalid runner config ${configPath}: token is missing (set "token" or ORCH_RUNNER_TOKEN)`);

  mkdirSync(expandHome(raw.dataDir), { recursive: true });
  // Realpath'd so bind-mount sources and in-container paths agree (e.g. macOS /tmp → /private/tmp).
  const dataDir = realpathSync(expandHome(raw.dataDir));

  const { resources } = raw.sandbox;
  let sandbox: SandboxConfig = { provider: "docker", resources };
  if (raw.sandbox.provider === "kubernetes") {
    const kubernetes = resolveKubernetesConfig(raw.sandbox.kubernetes ?? RawKubernetes.parse({}), configEnv);
    if (raw.dockerRuntime) throw new Error(`Invalid runner config ${configPath}: dockerRuntime applies to the docker provider only; use sandbox.kubernetes.runtimeClassName`);
    const host = raw.hostBind;
    if (isLoopback(host)) {
      throw new Error(`Invalid runner config ${configPath}: egress pods cannot reach a loopback bind; set hostBind to 0.0.0.0 or the pod IP`);
    }
    // Every sandbox object carries `orch.runner=<runnerId>`.
    if (raw.runnerId.length > 63 || !LABEL_VALUE_RE.test(raw.runnerId)) {
      throw new Error(`Invalid runner config ${configPath}: runnerId must be a valid kubernetes label value (≤63 characters, alphanumerics and -._ inside)`);
    }
    if (!kubernetes.nodeName) {
      console.warn("[config] NODE_NAME is not set: sandbox pods are not pinned; dataClaim must be ReadWriteMany");
    }
    sandbox = { provider: "kubernetes", resources, kubernetes };
  } else if (raw.sandbox.kubernetes) {
    console.warn('[config] sandbox.kubernetes is ignored: sandbox.provider is "docker"');
  }
  // Kubernetes sandboxes mount only subPaths of the data PVC (mounted at dataDir).
  const insideData = (key: string, p: string): boolean => {
    if (sandbox.provider !== "kubernetes" || isWithin(p, dataDir)) return true;
    console.warn(`[config] ${key} entry ${p} is outside dataDir ${dataDir}, which kubernetes sandboxes cannot mount; dropped`);
    return false;
  };

  const allowedRoots: string[] = [];
  for (const root of raw.allowedRoots) {
    const abs = expandHome(root);
    if (!isAbsolute(root) && !root.startsWith("~")) {
      console.warn(`[config] allowedRoots entry ${JSON.stringify(root)} is not absolute; dropped`);
      continue;
    }
    if (!existsSync(abs)) {
      console.warn(`[config] allowedRoots entry ${abs} does not exist; dropped`);
      continue;
    }
    const real = realpathSync(abs);
    if (!insideData("allowedRoots", real)) continue;
    // Parents of dataDir (dataDir itself, `~`) stay: `resolveWorkspacePath` refuses workspaces that overlap an owned dir.
    const owned = ownedDirOverlap(real, dataDir);
    if (owned?.inside) {
      console.warn(`[config] allowedRoots entry ${real} is inside the runner-owned ${owned.dir}, which is never a workspace; dropped`);
      continue;
    }
    if (!allowedRoots.includes(real)) allowedRoots.push(real);
  }
  const skillDirs = raw.skillDirs.map(expandHome).filter((dir) => insideData("skillDirs", existsSync(dir) ? realpathSync(dir) : dir));

  return {
    serverUrl: raw.serverUrl,
    token,
    runnerId: raw.runnerId,
    labels: raw.labels,
    maxConcurrentJobs: raw.maxConcurrentJobs,
    maxManagers: raw.maxManagers,
    maxAssistants: raw.maxAssistants,
    allowedRoots,
    acceptUntrusted: raw.acceptUntrusted,
    dataDir,
    skillDirs,
    commandDirs: raw.commandDirs.map(expandHome),
    ports: raw.ports,
    hostBind: raw.hostBind,
    dockerRuntime: raw.dockerRuntime,
    git: raw.git,
    sandbox,
  };
}
