# Kubernetes sandbox provider

A runner with `"sandbox": {"provider": "kubernetes"}` runs inside a cluster and starts each run's sandbox as pods
in its own namespace instead of Docker containers. Flows don't change: `sandbox.provider` stays `"docker"` (it means
"container sandbox"), and `runnerLabels` decide which runner, and so which backend, takes a run.

Example config: [`runner.kubernetes.example.json`](runner.kubernetes.example.json). The Helm chart
[`helm/agent-orchestrator`](helm/agent-orchestrator/README.md) deploys the server and such runners with everything
below (RBAC, policies, pod environment) wired up.

## What a run creates

All objects are labelled `orch.runner=<runnerId>`, `orch.run=<runId>`, `orch.role=sandbox|egress`,
`app.kubernetes.io/managed-by=orch-runner`. `<r>` is the lowercased run id and `<t>` a short hash of the runner id, so
an unpinned retry on another runner cannot collide with a live attempt. Pod selectors also include `orch.runner`.

| Object | Name | Purpose |
|---|---|---|
| NetworkPolicy | `orch-run-<r>-<t>` | Sandbox pod: no ingress; egress only to its egress pod on TCP 3128 (no DNS). |
| NetworkPolicy | `orch-egress-<r>-<t>` | Egress pod: ingress from its sandbox on 3128; egress to the runner's MCP and gateway ports (`sandboxHost`), DNS, and, in `open` mode or with a non-empty `allowlist`, 80/443 anywhere except link-local (`169.254.0.0/16`, `fe80::/10`). |
| Secret | `orch-egress-<r>-<t>` | squid.conf, mounted at `/etc/squid/orch.conf`. |
| Pod + Service | `orch-egress-<r>-<t>` | squid (`orch/egress`); the sandbox's proxy URL holds the Service's ClusterIP. |
| Secret | `orch-run-<r>-<t>` | The run env (the gateway bearer), loaded with `envFrom`; never in kubectl argv or the Pod spec. |
| Pod | `orch-run-<r>-<t>` | The sandbox: `sleep infinity` under `tini` (PID 1, reaps orphans), started by the image entrypoint; runner uid/gid, restricted pod security. |

The policies are created first, so no pod of a run ever runs unpoliced. Squid still enforces the domain allowlist and
the runner ports; the policies bound what squid can reach at all. The run's objects are deleted when the sandbox is
destroyed, and every object with the runner's label is deleted when the runner starts.

Sandbox mounts are subPaths of the runner's data PVC (`dataClaim`): worktrees, `github_repo` run repos and repo
caches, PR checkouts, run sessions/context/config, `allowedRoots` repos and skill dirs. A mount whose source is
outside `dataDir` fails the run, except the optional omp user dirs (`~/.omp/agent/{agents,skills}`), which are skipped
with a line in the run log. The runner-owned `repos`, `worktrees`, `runs` and `checkouts` under `dataDir` must be real
directories on the PVC: a symlink off the claim fails every run that mounts from it.

A run of a task with attachments ends up with the files it uses as files in its sandbox `$HOME`
(`runs/<runId>/home-<runnerId>` on the claim; [Helm README, "Task attachments"](helm/agent-orchestrator/README.md#task-attachments)).
Size the claim for the largest set one run may download at once, times the runs at once; the copy is removed with
the sandbox. The runner pod fetches each file from the server at the runner's own `serverUrl` (the chart's
`runners.list[].serverUrl`): empty for the chart's runners, which then reach the server over the in-cluster Service,
and set only for a runner outside the cluster, which then goes through the ingress. Where the runner holds the bytes
before the sandbox has them is not fixed by these deployment files, so they size no storage on the runner pod for it.

## Runner pod

- `kubectl` ≥ 1.30 on `PATH`, against an API server ≥ 1.30 (exec over WebSocket forwards stdin EOF).
- The service-account token is mounted (kubectl uses it; the namespace defaults to the service account's).
- `POD_IP` and `NODE_NAME` from the downward API (`status.podIP`, `spec.nodeName`). `POD_IP` is the default
  `sandboxHost`; `NODE_NAME` pins sandbox pods to the runner's node. Without `NODE_NAME` the runner warns at
  startup and does not pin, so `dataClaim` must be ReadWriteMany.
- The PVC root is mounted at `dataDir`.
- `HOME` under `dataDir` (e.g. `/data/home`), so `omp login` state and `~/.omp/agent/{agents,skills}` land on the
  PVC. Otherwise those optional mounts are skipped with a run-log warning.
- The run's `$HOME` is `runs/<runId>/home-<runnerId>` on the data PVC (created fresh per attempt by the runner);
  `/tmp` is an in-memory emptyDir that counts against the sandbox pod's memory limit. Sessions
  (`runs/<runId>/sessions`) stay on the PVC for retries. Task attachments a run downloads land in that `$HOME`
  (disk-backed, removed with the sandbox), so their size counts against the claim, not against memory.
- A non-root uid: sandboxes run as the runner's uid/gid and never set `fsGroup`. The runner pod may set `fsGroup`
  with `fsGroupChangePolicy: OnRootMismatch` (the chart does), so a new claim becomes writable for that uid while
  kubelet skips the recursive chown once the root matches. The runner refuses to start as root.
- `hostBind` `0.0.0.0` or the pod IP; a loopback `hostBind` is a config error (egress pods could not connect). The
  auth-broker stays on `127.0.0.1`.
- `runnerId` must be a valid label value (≤ 63 characters). `dockerRuntime` is rejected; use
  `sandbox.kubernetes.runtimeClassName`.
- The token may come from `ORCH_RUNNER_TOKEN` (e.g. a Secret) instead of `token` in the config file; the
  variable wins and is not passed on to omp.

```yaml
env:
  - name: POD_IP
    valueFrom: { fieldRef: { fieldPath: status.podIP } }
  - name: NODE_NAME
    valueFrom: { fieldRef: { fieldPath: spec.nodeName } }
  - name: HOME
    value: /data/home
volumeMounts:
  - { name: data, mountPath: /data }
```

## Paths

`allowedRoots` and `skillDirs` must be under `dataDir`; entries outside it are dropped at startup with a warning.
`allowedRoots` entries inside the runner-owned `repos`, `worktrees`, `runs` or `checkouts` dirs are dropped too (on
any provider), so keep `local_path` repos in a sibling such as `/data/projects`. `dataDir` itself (or a parent) may
stay an allowed root, but a workspace that is or contains an owned dir is refused when the run starts.
`commandDirs` are unrestricted: commands are read on the runner, never mounted.

## `sandbox.kubernetes` fields

| Field | Default | |
|---|---|---|
| `namespace` | service-account namespace | Where run objects are created. |
| `dataClaim` | `orch-runner-data` | PVC mounted at `dataDir` in the runner pod. |
| `sandboxHost` | `POD_IP` | IP or DNS name egress pods reach the runner on. |
| `runtimeClassName` | none | Sandbox pod only (e.g. gVisor). |
| `imagePullSecrets` | `[]` | Both pods. |
| `egressImage` | `orch/egress:latest` | |
| `sandboxImage` | `orch/sandbox-omp:latest` | Pulled for runs whose flow keeps the default `sandbox.image` (`orch/sandbox-omp:latest`), task managers and built-in flows included. |
| `nodeSelector`, `tolerations` | `{}`, `[]` | Both pods. |
| `runnerPodLabels` | none (the chart sets the runner pod's labels) | Egress policy peer for the runner pod, next to the ipBlocks; must not be empty. |

`sandboxHost` must be the runner pod's IP or a name that resolves to pod IPs (a headless Service). Loopback,
unspecified addresses and `localhost` are rejected. It is resolved when a sandbox is created and written into the
egress policy as `/32` (`/128`) ipBlocks. A ClusterIP Service name
does not work: policies apply after DNAT, so traffic to the Service IP never matches the pod-IP ipBlock.

Whether an ipBlock matches pod IPs is left to the CNI: Calico matches them, Cilium (by default) and GKE Dataplane V2
do not. Set `runnerPodLabels` to the runner pod's labels (the chart does) so the egress policy also selects the
runner pod by label; that peer only matches when the runner pod is in `namespace`.

## `sandbox.resources`

CPU and memory of a run's pods, requests and limits alike. Every field is optional and falls back on its own:

| Block | Pod | `cpu` | `memory` |
|---|---|---|---|
| `egress` | squid egress proxy | `"250m"` | `"512Mi"` |
| `sandbox` | sandbox of every run except managers | `"1"` | `"2Gi"` |
| `manager` | sandbox of a task's manager run | `"500m"` | `"1Gi"` |

- `cpu` is a number or a string (`1`, `"0.5"`, `"250m"`), in steps of `1m`. `memory` is a string with a unit (`Ki`, `Mi`,
  `Gi`, `Ti`, or decimal `k`, `M`, `G`, `T`), rounded down to whole MiB. Anything else, zero included, is a config error
  naming the path.
- A flow's `sandbox.cpus` and `sandbox.memoryMb` win over `sandbox` and `manager`, each on its own. Flows saved before
  these fields became optional carry their stored values (2 CPUs and 4096 MB unless changed) until the fields are cleared
  in the flow editor.
- A server from before these fields became optional fills in 2 CPUs and 4096 MB wherever a flow leaves them unset,
  managers and built-in flows included, so `sandbox` and `manager` have no effect until it is upgraded too. An older
  runner keeps applying its own default of 2 CPUs and 4096 MB.
- `sandbox` and `manager` apply to the docker provider too. `egress` does not: the docker egress container has no limits.
- `/tmp` of the sandbox is memory-backed (at most 2Gi), so files there count against the pod's memory limit: a run that
  fills it can be killed for lack of memory. `$HOME` and the workspace are on the PVC and do not count. Downloads of
  task attachments go to `$HOME`, not `/tmp`, so they need PVC space, not memory.
- A run reserves its sandbox plus its egress pod: 1.25 CPU and 2.5Gi by default, 750m and 1.5Gi for a manager. Size a
  ResourceQuota for `maxConcurrentJobs` runs and `maxManagers` managers of every runner in the namespace, plus the runner
  pods, plus what flows set above the defaults.

## Cluster requirements

- **A CNI that enforces NetworkPolicy** (Calico, Cilium, …). Without one the policies are accepted and ignored, and
  sandboxes are not isolated; the runner cannot detect this.
- The data PVC: ReadWriteOnce with node pinning (`NODE_NAME`), or ReadWriteMany without. ReadWriteOncePod does not
  work: sandbox pods mount the same claim as the runner pod.
- `egressImage`, `sandboxImage` and every other `sandbox.image` a flow names must be pullable from the cluster
  (`imagePullSecrets`).
- Docker's `--pids-limit 1024` has no per-pod field: set the kubelet's `podPidsLimit`.
- The egress pod has a TCP readiness probe: the CNI must let the kubelet reach pods despite their NetworkPolicies
  (the default in Calico and Cilium).
- Upgrade the server before connecting kubernetes runners: an older server drops a hello advertising `kubernetes`.

## RBAC

A namespaced Role bound to the runner's service account:

| apiGroup | resource | verbs | provider call |
|---|---|---|---|
| `""` | pods | create, delete, get, list, watch | `create` (stdin), `delete -l … --wait`, `get pod` |
| `""` | pods/exec | create, get | `kubectl exec` |
| `""` | pods/log | get | failure diagnostics |
| `""` | services | create, delete, get, list, watch | `create` (stdin), `delete -l … --wait` |
| `""` | secrets | create, delete, get, list, watch | `create` (stdin), `delete -l … --wait` |
| `networking.k8s.io` | networkpolicies | create, delete, get, list, watch | `create` (stdin), `delete -l … --wait` |

Selector delete needs `list` and `delete`. `--wait` then waits for each object through an informer (`get`, `list`,
`watch`); without `watch` kubectl exits non-zero after the delete succeeded, and `destroy()` reports it as failed.
`watch` on secrets exposes nothing `list` does not. No `deletecollection`. `pods/exec` needs `create`, plus `get` on
API server versions where WebSocket exec authorizes as `get`. No other resource is accessed.

## Hardening

Sandbox processes run under `orch-guard`, a seccomp launcher in the sandbox image, on top of `RuntimeDefault`. It refuses
the syscalls that profile forbids, plus `ptrace` and `process_vm_readv`/`process_vm_writev`, which the profile allows. The
kernel then takes the guard's refusal instead of the runtime's, so an agent's attempt causes no seccomp audit entry and no
AppArmor denial, and does not reach the `sys_enter` tracepoint. A monitor that hooks `sys_exit` (some eBPF agents) may
still see the failed call. The guard needs no node setup. Debuggers, `strace` and LeakSanitizer
(`ASAN_OPTIONS=detect_leaks=0`) do not work under it, in any sandbox, Docker ones included.

- Update both the sandbox image (`sandboxImage`) and the runner: the runner starts every process through the guard, and
  the image contains it. With an older image a run continues, and its log says that forbidden syscalls are not blocked.
- Rebuild custom images built `FROM orch/sandbox-omp`. Other images can copy the static binary:
  `COPY --from=orch/sandbox-omp:latest /usr/local/bin/orch-guard /usr/local/bin/orch-guard`.
- An image for another architecture than its node's (emulation) cannot install the filter, and its runs fail.

Restrict ingress to the runner pod to the runner's own egress pods (`orch.role=egress`,
`app.kubernetes.io/managed-by=orch-runner`, `orch.runner=<runnerId>`) on the MCP and gateway ports; the chart's
`runner-networkpolicy.yaml` does exactly that. Sandbox pods need no rule: their policy lets them reach only their
egress pod, and their proxy env (`NO_PROXY` empty) sends the MCP and gateway URLs through squid, so runner traffic
always arrives from an egress pod. A sandbox rule could only ever match if a sandbox ran without its policy. Each
run's MCP endpoint and the gateway also require their bearer secrets.
