# Agent Orchestrator Helm chart

Deploys the orchestrator server (web UI, API, SQLite) and any number of runners that use the
[Kubernetes sandbox provider](../../kubernetes.md): every run's sandbox and squid egress proxy are pods in the
runners' namespace, which is always separate from the server's.

| Object | Per | Notes |
|---|---|---|
| Deployment, Service, PVC, ConfigMap, Secret, Ingress, NetworkPolicy | server | One replica, `Recreate` (SQLite on a ReadWriteOnce volume). |
| StatefulSet, PVC, ConfigMap, Secret, NetworkPolicy | runner (`runners.list`) | One pod per runner identity. |
| ServiceAccount, Role, RoleBinding, headless Service, sandbox baseline NetworkPolicy | runners namespace | Only when `runners.list` is non-empty. |

## Prerequisites

- Kubernetes ≥ 1.30 (the runner's `kubectl exec` relies on WebSocket exec forwarding stdin EOF).
- A CNI that enforces NetworkPolicy (Calico, Cilium, …). Without one, sandboxes are not isolated and nothing
  reports it.
- The kubelet's `podPidsLimit` set (there is no per-pod PID limit field).
- Registry access for `orch/server`, `orch/runner`, `orch/egress`, and every flow's `sandbox.image` (default
  `orch/sandbox-omp:latest`). Pull secrets go in `images.pullSecrets` (chart pods, sandbox and egress pods) and
  `runners.list[].sandbox.imagePullSecrets` (sandbox and egress pods only).

### Namespace

Server, runner, sandbox and egress pods all pass the `restricted` Pod Security Standard. `helm install
--create-namespace` does not label namespaces, and the runners need a second one, so create both up front:

```sh
for ns in orch orch-runners; do
  kubectl create namespace $ns
  kubectl label namespace $ns \
    pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/enforce-version=latest
done
```

`runners.namespace` (default `<release namespace>-runners`, here `orch-runners`) holds the runner StatefulSets,
their PVCs and RBAC, and every sandbox (sandboxes mount the runner's PVC, which is namespace-scoped). It must exist
and must differ from the release namespace; the chart refuses to render otherwise. The runners' Role can read
Secrets, exec into pods and delete pods in its whole namespace, so sharing one would hand a runner pod the server's
GitHub credentials and session secret. Runners share one service account, so runners that must not reach each
other's tokens and pods belong in separate releases with separate namespaces.

## Images

```sh
bun run images:k8s   # orch/sandbox-omp, orch/egress, orch/runner, orch/server (all :latest)
for i in sandbox-omp egress runner server; do
  docker tag orch/$i:latest registry.example.com/orch/$i:latest
  docker push registry.example.com/orch/$i:latest
done
```

The script pins omp and kubectl (`KUBECTL_VERSION` in `scripts/build-images.ts`) by sha256. Building
`deploy/runner.Dockerfile` by hand needs `--build-arg` `OMP_URL`, `OMP_SHA256`, `KUBECTL_VERSION` and
`KUBECTL_SHA256` (the published `https://dl.k8s.io/release/<version>/bin/linux/<arch>/kubectl.sha256`).

The runner image runs as uid/gid 1000 (`USER 1000:1000`), as does the server image's `bun` user. If you change
`podSecurity.runAsUser`/`runAsGroup`, the images must work under that uid; sandboxes run as the runner's uid/gid.

## Public URL and Origin check

Set `server.publicUrl` to exactly the origin browsers use (scheme, host and port). With the ingress enabled it
defaults to `https://<ingress.host>` (`http://` without `ingress.tls`). Browser WebSockets
(`/api/runs/:id/stream`, `/api/tasks/:id/stream`) whose `Origin` differs are closed with 4403: the UI loads, but
live output never arrives. Runners send no Origin and are not affected.

## GitHub App

- Webhook URL: `https://<ingress host>/github/webhook`; its secret goes in `github-webhook-secret`.
- User-authorization callback URL: `https://<ingress host>/auth/callback`.
- Private key in `github-app.pem`, client secret in `github-client-secret`, and a `session-secret` of at least 32
  characters (`openssl rand -base64 48`).

```sh
kubectl create secret generic orch-server -n orch \
  --from-file=github-app.pem=./my-app.private-key.pem \
  --from-literal=github-client-secret=… \
  --from-literal=github-webhook-secret=… \
  --from-literal=session-secret="$(openssl rand -base64 48)"
```

```yaml
server:
  existingSecret: orch-server
  config:
    auth: { mode: github, allowedLogins: [octocat] }
    github: { kind: app, appId: 123456, clientId: Iv1.0123456789abcdef }
```

A personal access token instead (`github.kind: pat`) goes in `github-token`; `auth.mode: github` requires an App.
The server reads these from `ORCH_SESSION_SECRET`, `ORCH_GITHUB_TOKEN`, `ORCH_GITHUB_CLIENT_SECRET` and
`ORCH_GITHUB_WEBHOOK_SECRET`; secrets in `server.config` are rejected at render time. `server.secrets` creates the
Secret from values instead (they then live in the Helm release).

`auth.mode: password` takes its `password` from `auth-password` (`ORCH_AUTH_PASSWORD`) and its `sessionSecret` from
`session-secret`; a `matrix` block takes its `accessToken` from `matrix-access-token` (`ORCH_MATRIX_ACCESS_TOKEN`).

See [`ci/example-values.yaml`](ci/example-values.yaml) for a complete production-shaped values file.

## Ingress

One rule, path `/` (`Prefix`), to the server Service. It covers the SPA, `/api/*` with the run and task stream
WebSockets, `/auth/*`, `/github/webhook` and `/runner/ws`. ingress-nginx and Traefik forward WebSocket upgrades
without extra configuration. For ingress-nginx, add:

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"   # idle browser stream sockets (default 60 s)
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-body-size: 25m         # GitHub's maximum webhook payload
```

The chart refuses an ingress in front of `auth.mode: none` unless `ingress.allowUnauthenticated` is set.

In-cluster runners connect to the Service (`ws://<release>-agent-orchestrator-server.<ns>.svc:7800/runner/ws`),
not the ingress; set `serverUrl` only for a runner outside the cluster. The server's NetworkPolicy admits the
chart's runner pods and `server.networkPolicy.ingressFrom` (default: the `ingress-nginx` namespace); adjust it for
another controller. `kubectl port-forward` is unaffected.

## Install

1. Server only:

   ```sh
   helm install orch deploy/helm/agent-orchestrator -n orch -f my-values.yaml
   ```

2. Register a runner (the server prints `runnerId=…` and `token=…`; the token is shown once):

   ```sh
   kubectl exec -n orch deploy/orch-agent-orchestrator-server -- \
     bun packages/server/src/main.ts runner-token create --name k8s --labels k8s [--owner <login>]
   ```

3. Store the token in the runners' namespace (`orch-runners`, not the server's):

   ```sh
   kubectl create secret generic orch-runner-k8s -n orch-runners --from-literal=token=<token>
   ```

4. Add the runner and upgrade:

   ```yaml
   runners:
     list:
       - name: k8s            # DNS label, used in object names
         id: <runnerId>
         existingSecret: orch-runner-k8s
         labels: [k8s]
   ```

   ```sh
   helm upgrade orch deploy/helm/agent-orchestrator -n orch -f my-values.yaml
   ```

Flows pick the runner through `runnerLabels` (here `k8s`). Every `runners.list` field falls back to
`runners.defaults`; `config` takes extra `runner.json` keys (`allowedRoots`, `skillDirs`, `commandDirs`, `git`,
`ports`). The chart owns `serverUrl`, `runnerId`, `dataDir`, `hostBind` and `sandbox`; the token comes from
`ORCH_RUNNER_TOKEN`, and the namespace, `sandboxHost` and node from the pod.

## Model credentials

Each runner's `HOME` is `/data/home` on its PVC, so omp credentials persist across restarts. Add them once per
runner, then restart the runner pod (the gateway picked up a newly added credential only after a restart in
testing):

- **Login** (OAuth providers; `omp auth-broker list` shows them). omp prints an authorization URL; open it in any
  browser and paste the final redirect URL or code back at the prompt. No port-forward is needed:

  ```sh
  kubectl exec -it -n orch-runners orch-agent-orchestrator-runner-k8s-0 -- omp auth-broker login anthropic
  ```

- **Import** a CLIProxyAPI auth dump, once:

  ```sh
  kubectl cp ./auth orch-runners/orch-agent-orchestrator-runner-k8s-0:/tmp/auth
  kubectl exec -n orch-runners orch-agent-orchestrator-runner-k8s-0 -- sh -c 'omp auth-broker import /tmp/auth && rm -rf /tmp/auth'
  ```

  Do not re-run an import on every start: it overwrites the stored credential, including a refresh token the
  broker has since rotated, with the file's copy.

- **API keys**: the broker does not serve keys from its environment. Upload them once from a shell in the pod:

  ```sh
  kubectl exec -it -n orch-runners orch-agent-orchestrator-runner-k8s-0 -- bash
  $ read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
  $ OMP_AUTH_BROKER_URL=http://127.0.0.1:7803 omp auth-broker migrate --from-local --include-env
  ```

  (`7803` is `ports.broker`; the broker listens on loopback only.)

```sh
kubectl rollout restart statefulset/orch-agent-orchestrator-runner-k8s -n orch-runners
```

## Repos and skills

The Kubernetes provider mounts only from the runner's PVC (`/data`). Put `local_path` repos under it (e.g.
`/data/projects`, by `kubectl exec … git clone`) and list them in `config.allowedRoots`; entries outside `/data` are
dropped at startup. `/data/repos`, `/data/worktrees`, `/data/runs` and `/data/checkouts` belong to the runner
(`github_repo` caches and run repos, run dirs, PR checkouts): `allowedRoots` entries inside them are dropped, and a
workspace that is or contains one is refused at run start. `skillDirs` default to `~/.omp/agent/skills` and
`~/.claude/skills`, which are on the PVC. `github_checkout` (PR reviews) and `github_repo` workspaces need nothing.

## Storage

- Runner PVCs default to ReadWriteOnce: sandbox pods mount the same claim and are pinned to the runner's node
  (`NODE_NAME`). That is also why the runner pod's `nodeSelector`/`tolerations` default to the sandbox ones.
  ReadWriteMany works too. ReadWriteOncePod cannot work and is rejected.
- `repos`, `worktrees`, `runs` and `checkouts` on the claim must stay real directories: sandboxes mount subPaths of
  them, and a symlink off the claim fails every run that mounts from it.
- Pods use `fsGroup` with `fsGroupChangePolicy: OnRootMismatch`, so a new, empty claim becomes writable for the
  non-root uid without a root init container. Storage drivers that ignore `fsGroup` (hostPath, some NFS
  provisioners) need a claim whose root is already owned by uid/gid 1000. Sandbox pods never set `fsGroup`.
- Both PVC kinds carry `helm.sh/resource-policy: keep`.

## Network policies

- **Runner** (`runners.networkPolicy.enabled`): ingress only from the runner's own egress pods
  (`orch.role=egress`, `app.kubernetes.io/managed-by=orch-runner`, `orch.runner=<id>`) on the MCP and gateway
  ports. Sandbox pods are not listed: their per-run policy lets them reach only their egress pod, and their proxy
  env sends the MCP and gateway URLs through squid, so runner traffic always comes from an egress pod. Runner egress
  stays open (API server, orchestrator server, GitHub, model providers).
- **Sandbox baseline**: a deny-all policy for every `orch.role=sandbox` pod; policies are additive, so it only
  matters if a per-run policy is missing.
- **Server** (`server.networkPolicy.enabled`): ingress on 7800 from the chart's runner pods and `ingressFrom`.

## Upgrading

- Upgrade the server before the Kubernetes runners: an older server drops a hello that advertises `kubernetes`.
- A runner StatefulSet replaces its pod by deleting it first. Its live runs end; on start the new pod deletes the
  runner's leftover sandbox objects.
- The server Deployment uses `Recreate`: expect a short outage per upgrade.
- Config changes roll the pods (checksum annotations), and so do changes to chart-managed secrets
  (`server.secrets.*`, a runner's inline `token`). Secrets reach the pods as env vars, read only at start, and the
  chart cannot see into an `existingSecret`: after rotating one, restart the pods yourself
  (`kubectl rollout restart deployment/<release>-agent-orchestrator-server` or
  `statefulset/<release>-agent-orchestrator-runner-<name>`).

## Uninstall

```sh
helm uninstall orch -n orch
# PVCs are kept. Leftover sandbox objects of the runners, if any:
kubectl delete pod,service,secret,networkpolicy -n orch-runners -l app.kubernetes.io/managed-by=orch-runner
```
