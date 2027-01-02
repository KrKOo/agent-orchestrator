# Agent Orchestrator Helm chart

Deploys the orchestrator server (web UI, API, SQLite), any number of runners that use the
[Kubernetes sandbox provider](../../kubernetes.md) (every run's sandbox and squid egress proxy are pods in the
runners' namespace, which is always separate from the server's), and optionally a shared Gitea
(["Gitea (optional)"](#gitea-optional)).

| Object | Per | Notes |
|---|---|---|
| Deployment, Service, PVC, ConfigMap, Secret, Ingress, NetworkPolicy | server | One replica, `Recreate` (SQLite on a ReadWriteOnce volume). |
| StatefulSet, PVC, ConfigMap, Secret, NetworkPolicy | runner (`runners.list`) | One pod per runner identity. |
| ServiceAccount, Role, RoleBinding, headless Service, sandbox baseline NetworkPolicy | runners namespace | Only when `runners.list` is non-empty. |
| Deployment, Service, PVC, ConfigMap, Ingress, NetworkPolicy | Gitea (`gitea.enabled`) | One replica in `gitea.namespace`; off by default. |

## Prerequisites

- Kubernetes ≥ 1.30 (the runner's `kubectl exec` relies on WebSocket exec forwarding stdin EOF).
- A CNI that enforces NetworkPolicy (Calico, Cilium, …). Without one, sandboxes are not isolated and nothing
  reports it.
- The kubelet's `podPidsLimit` set (there is no per-pod PID limit field).
- Registry access for `orch/server`, `orch/runner`, `orch/egress`, `orch/sandbox-omp` (set `images.*` to where you
  pushed them; `images.sandbox` replaces the default `sandbox.image` of flows and task managers), any other
  `sandbox.image` a flow names and, with Gitea enabled, `docker.gitea.com/gitea`. Pull secrets go in
  `images.pullSecrets` (chart pods, sandbox and egress pods) and `runners.list[].sandbox.imagePullSecrets` (sandbox
  and egress pods only).

### Namespace

Server, runner, sandbox, egress and Gitea pods all pass the `restricted` Pod Security Standard. `helm install
--create-namespace` does not label namespaces, and the runners (and Gitea, if enabled) need their own, so create
them up front:

```sh
for ns in orch orch-runners orch-gitea; do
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

`gitea.namespace` (default `<release namespace>-gitea`, here `orch-gitea`) holds every Gitea object; skip it when
Gitea stays disabled. It must exist and must differ from the runners' namespace ("Gitea (optional)", "Namespace").

## Images

```sh
bun run images:k8s --repository registry.example.com/orch   # sandbox-omp, egress, runner, server (all :latest)
for i in sandbox-omp egress runner server; do
  docker push registry.example.com/orch/$i:latest
done
```

`--name <image>=<name>` (repeatable; images `sandbox`, `egress`, `runner`, `server`) and `--tag <tag>` change the rest
of the reference, e.g. `--name runner=my-runner --tag v1`. Without options the images are `orch/<name>:latest`.
Images are built for the host's arch; pass `--platform linux/amd64` (or `linux/arm64`) when the cluster's differs.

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
`session-secret`; a `matrix` block takes its `accessToken` from `matrix-access-token` (`ORCH_MATRIX_ACCESS_TOKEN`),
a `gitea` block its `token` from `gitea-token` (`ORCH_GITEA_TOKEN`).

`server.config.gitea` (`url`, `org`) names the one Gitea organization the server accepts workspaces from. It is
independent of the top-level `gitea.*` values, which deploy an instance: set it by hand for that instance too. One `url`
is meant for the server, the runners and the user's browser, so use the browser-facing address (the Ingress), reachable
from the server and runner pods. The in-cluster Service URL works for the pods but breaks the web UI's repository, branch
and pull request links and its checkout command. Runners clone from and push to it: it must answer them without redirects
(e.g. http to https), and a private CA must be in the runner image's system trust store, because the host's git config is
ignored there. The token reaches everything its Gitea user can, so use a dedicated user limited to that organization
(["Agent credentials"](#agent-credentials)).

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
    nginx.ingress.kubernetes.io/proxy-body-size: 25m         # webhook minimum; task attachments need the largest file
```

`proxy-body-size` caps every request body, so it also caps each task attachment upload: set it to the larger of
`25m` and the largest file users may attach ("[Task attachments](#task-attachments)"), and never below `25m`, which
GitHub's webhook payloads need. The chart refuses an ingress in front of `auth.mode: none` unless
`ingress.allowUnauthenticated` is set.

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

## Sandbox resources

`runners.defaults.sandbox.resources` sizes the pods a runner starts per run; a value is request and limit alike:

|Key|Pod|`cpu`|`memory`|
|---|---|---|---|
|`egress`|squid egress proxy of every run|`250m`|`512Mi`|
|`sandbox`|sandbox of every run except managers|`1`|`2Gi`|
|`manager`|sandbox of task manager runs|`500m`|`1Gi`|

A runner overrides single fields; the others keep their default:

```yaml
runners:
  list:
    - name: k8s
      sandbox:
        resources:
          sandbox: { memory: 4Gi }
```

- `runners.defaults.resources` and `runners.list[].resources` are something else: the runner pod itself.
- A flow's own CPUs or memory win over `sandbox`, each on its own. Flows saved before these defaults existed carry 2 CPUs
  and 4096 MB until the two fields are cleared in the flow editor.
- `/tmp` of a sandbox is a memory-backed `emptyDir`: files there count against the sandbox pod's memory limit.
- The runner checks the values when it starts and refuses invalid ones with the path in its log. Changing them rolls the
  runner pod, which ends its live runs.
- `null` (an empty key) in `runners.list[].sandbox.resources` keeps the value from `runners.defaults`. In
  `runners.defaults` it removes the chart's value, and the runner applies its built-in default, the one in the table.
- Upgrade the server as well: an older one sends 2 CPUs and 4096 MB for whatever a flow leaves unset, managers included,
  and these win over `sandbox` and `manager`. An older runner image ignores this block and applies its own default of
  2 CPUs and 4096 MB.
- For a ResourceQuota on the runners' namespace: a run reserves sandbox plus egress, by default 1.25 CPU and 2.5Gi, a
  manager 750m and 1.5Gi. A runner with the default `maxConcurrentJobs: 2` and `maxManagers: 1` so needs up to 3.25 CPU
  and 6.5Gi, plus the runner pod itself and whatever flows set above the default. A quota on CPU or memory also
  requires `resources` on the runner pod, which has none by default.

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
`~/.claude/skills`, which are on the PVC. `github_checkout` (PR reviews) and `github_repo` workspaces need no clone.

Set `config.git` (`authorName`, `authorEmail`) for flows that commit: the runner pod has no git identity of its own, and
`git_commit` steps fail with "Author identity unknown" without one.

## Storage

- Runner PVCs default to ReadWriteOnce: sandbox pods mount the same claim and are pinned to the runner's node
  (`NODE_NAME`). That is also why the runner pod's `nodeSelector`/`tolerations` default to the sandbox ones.
  ReadWriteMany works too. ReadWriteOncePod cannot work and is rejected.
- `repos`, `worktrees`, `runs` and `checkouts` on the claim must stay real directories: sandboxes mount subPaths of
  them, and a symlink off the claim fails every run that mounts from it.
- Pods use `fsGroup` with `fsGroupChangePolicy: OnRootMismatch`, so a new, empty claim becomes writable for the
  non-root uid without a root init container. Storage drivers that ignore `fsGroup` (hostPath, some NFS
  provisioners) need a claim whose root is already owned by uid/gid 1000. Sandbox pods never set `fsGroup`.
- All PVCs (server, runners, Gitea's `gitea-data`) carry `helm.sh/resource-policy: keep`.

## Task attachments

Files attached to a task ([#157](https://github.com/KrKOo/agent-orchestrator/issues/157)) are uploaded by the browser in
one raw `POST /api/task-attachments` per file and kept under the server's `dataDir` (`/data/attachments` on the
server PVC). Only metadata lives in SQLite; the bytes never enter the database, a prompt or a task message. The
runner of a run of the task fetches them on demand with two authenticated routes, which answer only for the run's
own task: `GET /runner/runs/:runId/attachments` lists the run's attachments and
`GET /runner/runs/:runId/attachments/:attachmentId` streams one file. The runner pod fetches from the server like
its connection does: in-cluster runners over the Service, runners outside the cluster over `serverUrl`, through
the ingress. The file then reaches the sandbox as a file in its `$HOME`; where the runner holds the bytes on its
way there is not fixed by the deployment files, which therefore size no storage on the runner pod for it. Three
places need room and a large enough request body size: the server PVC, the proxy in front of the server, and the
sandbox's `$HOME` ([`deploy/kubernetes.md`](../../kubernetes.md)).

### Server storage

`server.persistence.size` (default `5Gi`) holds the database and `attachments/`, plus themes only when
`server.config.ui.themesDir` points under `dataDir` (the built-in ones ship in the image). An attachment is staged on upload and
claimed when a task is created from it: `POST /api/tasks` claims the staged attachment IDs atomically with the
creation of the task, so a creation that fails claims none of them and they stay staged, where a retry can claim
them. So both count: the claimed files of every task, staged uploads that were never claimed (or whose task creation
failed), and uploads in flight. A staged upload that is not wanted is freed through its discard route,
`DELETE /api/task-attachments/:id`; nothing expires a claimed file automatically, so do
not plan around expiry of claimed files: no documented operation frees a claimed file, and deleting one by hand
leaves the database pointing at a file that is gone. Plan for the sum over tasks, not one file. The volume holds only
what is under `/data`; repository copies (`copy: true`) work in the server pod's `/tmp`,
which is the pod's ephemeral storage and not on the PVC, so they need ephemeral-storage room in the server pod
instead. The server's own configuration (limits on a single upload in `server.config`, which the server PR
documents) decides what one request may carry; the chart only sizes the volume and the ingress.

With Docker Compose it is the same layout: `orch-data` (the named volume mounted at `/data` in `deploy/compose.yml`)
holds `orch.sqlite` and `attachments/` together, so size it by the same rule. A named volume has no size limit of its
own; what bounds it is the free space of Docker's data root on the host, which the per-run sandbox volumes below
share. Back it up together with the database ("[Backups](#backups)").

If `5Gi` cannot hold what is needed, do one of these before users upload such files:

- Raise `server.persistence.size` in `values.yaml` and `helm upgrade`. The chart renders the PVC whenever
  `server.persistence.existingClaim` is empty, on a running install too, so the upgrade patches the claim with the
  new size: it grows when its StorageClass has `allowVolumeExpansion: true`, and the upgrade fails when it does not.
  A claim can only grow, never shrink.
- Resize the claim by hand, when you do not want the chart to do it: edit `spec.resources.requests.storage` on the
  PVC directly (the same StorageClass condition applies). Whether the pod sees the new size without a restart
  depends on the driver (`kubectl exec` into the pod and check `df /data`).
- Otherwise create a larger PVC yourself, copy `/data` over while the server is scaled to 0 (the database and the
  attachments together, see "[Backups](#backups)"), point `server.persistence.existingClaim` at it and
  `helm upgrade`. A claim named in `existingClaim` is outside the chart and is never resized by it.

### Request body size and timeouts

Each attachment is one request of the file's size, and a download by a run is one response of that size; both are
streamed, not held in memory. Whatever sits in front of the server must let a body of that size through, must not
buffer it away, and must not cut a slow transfer off. The settings below belong to the controller, not to the
chart: they are the ones to look at, not a verified complete list. Confirm their names, defaults and locations in
the documentation of the controller version in use.

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: 6g              # example: largest allowed file (default without it: 1m)
    nginx.ingress.kubernetes.io/proxy-request-buffering: "off"  # stream the upload to the server instead of buffering it
    nginx.ingress.kubernetes.io/proxy-buffering: "off"           # stream a download to the runner instead of buffering it
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
```

- **ingress-nginx**: `proxy-body-size` bounds every request body, so set it to the larger of the webhook minimum
  `25m` and the largest file users may upload (`6g` in the example); never lower it below `25m`, or GitHub webhook
  payloads above the new value are rejected. Buffering: with request buffering on (the controller's default) the
  controller writes an upload to a temporary file before it forwards it, the whole body, so an upload in flight
  needs room for its whole size. With response buffering on (the default too) it buffers a download, which is what
  a runner outside the cluster gets (`serverUrl` through the ingress), only up to `proxy-max-temp-file-size`
  (`proxy_max_temp_file_size`, `1024m` when unset): the rest of the download streams through. So either turn both
  off, as in the example, so nothing is spooled, or leave them on and give the controller pod writable space for
  every transfer in flight at once, not just for one: the largest file times the uploads that may run
  concurrently, plus the bounded part for each download in flight. Timeouts: a multi-GiB transfer on a slow link
  is one long request, so `proxy-read-timeout` and `proxy-send-timeout` apply to uploads and downloads alike. They
  cover the controller's side only. The time nginx waits on the browser is a controller ConfigMap setting, not an
  Ingress annotation, so it applies to every Ingress the controller serves:
  `client-body-timeout` (`client_body_timeout`, 60 s when unset) for an upload that stalls, and the matching
  setting for a download that stalls to a runner outside the cluster (nginx `send_timeout`; the controller's
  documentation names its ConfigMap key). Both are gaps between two read or write operations, not a total
  transfer time, so a slow but steady transfer is not cut off; raise them only if transfers are cut while
  stalled. The ConfigMap is the one the controller Deployment mounts; its name, the keys and the timeouts'
  exact meaning are in the controller's documentation.
- **Traefik**: no body limit by default. A `buffering` middleware on the route caps requests at
  `maxRequestBodyBytes`; raise that to the largest file. The same middleware keeps a body in memory only up to
  `memRequestBodyBytes` and writes the rest to its temporary storage. Leave `memRequestBodyBytes` at its default
  or another small value, never near the largest file: it is memory held per upload in the controller, for every
  site it serves, and concurrent uploads add up. Give the temporary storage room for the bodies in flight
  instead. Downloads are a response: a middleware that sets `maxResponseBodyBytes` caps them as well, so raise
  it to the largest file, and a response is likewise held in memory only up to `memResponseBodyBytes` and spilled
  to the temporary storage beyond that; keep that one small too. Any `respondingTimeouts` you configured apply to
  uploads and downloads as well, so they must cover a slow transfer. Confirm these field names in the Traefik
  version in use.
- **Docker Compose** (`deploy/compose.yml`, `deploy/Caddyfile`): the `reverse_proxy` directive sets no body limit
  and streams both directions. To cap uploads deliberately, add `request_body { max_size … }` to the site block,
  as `deploy/gitea/Caddyfile` does for git pushes; its `2GB` is the cap to copy only if it fits.

Set the limit to what is needed, never to unlimited: the same ingress carries the webhook and JSON routes, and an
unbounded body lets any logged-in user fill the server's disk. The chart's `server.config` has no upload setting
of its own; limits on a single upload, if the server configures any, are documented with the server configuration.

### Sandbox storage

A run that uses an attachment downloads it into its sandbox (`$HOME`, `/home/agent`), where the agent reads it as a
file: attachments are untrusted data, so they land in `$HOME`, never in the workspace or repository. That copy is
transient (removed with the sandbox), but it needs room:

- **Docker provider**: `$HOME` is the per-run named volume `orch-home-<runId>`, on the host's Docker storage, with no
  size cap. Size Docker's data root for the runs at once (`maxConcurrentJobs` plus `maxManagers`), each downloading
  the files it uses, plus the `orch-data` volume of the server when it runs on the same host.
- **Kubernetes provider**: `$HOME` is a subPath of the runner's PVC (`runs/<runId>/home-<runnerId>`), shared with the
  repo caches, run repos and worktrees. `runners.defaults.storage.size` (default `20Gi`) must hold them all plus the
  largest set of attachments one run may download, times the runs at once (`maxConcurrentJobs` plus `maxManagers`).
  If the claim is too small, the server's steps above apply the same way: raise `runners.list[].storage.size` for
  a fresh install, expand the claim when its StorageClass allows it, or create a larger one and set
  `runners.list[].storage.existingClaim` (a change that recreates the runner pod ends its live runs).

A download is a file in the sandbox, so where the agent puts it matters as much as where it arrives:

- `/tmp` is memory-backed (`emptyDir` with `medium: Memory`, `sizeLimit: 2Gi`; a tmpfs capped at 2 GiB with Docker)
  and counts against the sandbox's memory limit. A multi-GiB attachment copied there fills it and can get the run
  killed for lack of memory; keep such files in `$HOME`.
- An agent that extracts an archive next to the file, or makes copies of it, uses the same space as the file, on
  the Docker data root or the runner PVC; size for the file plus what a run may derive from it.

### Sizing example

The numbers here are an example, not a deployment assumption. With up to 20 files of 5 GiB per task:

| Place | Needs | Knob |
|---|---|---|
| Server PVC | 20 × 5 GiB = 100 GiB per task, plus every other task's files, staged-but-unclaimed uploads, uploads in flight and the database | `server.persistence.size` |
| Server volume (Compose) | the same 100 GiB per task and the same additions, on `orch-data` | free space of Docker's data root |
| Runner PVC (Kubernetes) | 100 GiB per run that downloads all of them, times concurrent runs with attachments (`maxConcurrentJobs` plus `maxManagers`), plus repos, run repos and worktrees | `runners.defaults.storage.size` |
| Docker data root | the same as the runner PVC, per run at once; plus the `orch-data` volume when the server runs on the same host | Docker `data-root` |
| Ingress | body of at least 5 GiB; with buffering on, temporary space for every transfer in flight at once | `proxy-body-size` (`6g` in the ingress-nginx example leaves room) |

The default `5Gi` (server) and `20Gi` (runner) volumes cannot hold this; both need a larger claim before users upload
such files. A backup of the server PVC must be taken together with the database (same volume, same point in time),
and keeps its size: plan for a second copy of the attachments where backups live.

### Backups

The attachments and the database are on the same volume, so a copy of `/data` taken while the server is not running
is consistent: the database knows exactly the files that exist. Never copy only the database, and never copy it
while the server runs: a restored database would then disagree with `attachments/`. A backup holds every
attachment, so store it like the database itself (a mode 0700 directory outside the repository checkout, files
at 0600).

With Docker Compose, stop the `server` service so SQLite is not written during the copy, archive the `orch-data`
volume from a one-off container and start the server again:

```sh
(
  set -e
  backup="$HOME/backups/orch/$(date +%F)"
  install -d -m 0700 "$backup"
  # The stop is a checked prerequisite: nothing is archived while the server may still write to its database.
  docker compose -f deploy/compose.yml stop server
  status=0
  # Written under a `.partial` name first: a copy that fails part-way leaves no file that looks like a backup.
  docker run --rm -v orch_orch-data:/data:ro -v "$backup":/backup alpine:3 \
    sh -c "umask 077; tar -C /data -czf /backup/orch-data.tgz.partial ." \
    && mv "$backup/orch-data.tgz.partial" "$backup/orch-data.tgz" || status=$?
  docker compose -f deploy/compose.yml start server
  [ "$status" -eq 0 ]
)
```

- The whole block runs in a subshell under `set -e`, so a failed step stops it and the block's status is that of
  the copy; it never ends the shell it is pasted into. When `docker compose … stop server` fails, nothing is
  archived: an archive of a running server would hold a database written to during the copy. The server is started
  again after the copy whatever its result, as long as the block itself runs to its end. When the shell running it
  dies first (an SSH session that drops during the copy of a large volume, say), the server stays stopped: run
  `docker compose -f deploy/compose.yml start server` to start it. When the copy fails,
  `orch-data.tgz.partial` stays behind for inspection; it is never renamed to the final name. Delete the
  `.partial` file before you retry.

- `orch_orch-data` is the Docker name of the volume: the Compose project name (`orch`, set in
  `deploy/compose.yml`) followed by the volume's key (`orch-data`). Another project name or `COMPOSE_PROJECT_NAME`
  changes the prefix; `docker volume ls` shows it.
- The one-off container mounts the volume read-only and only the backup directory read-write, so it can write
  nowhere else. It uses the same `alpine:3` image as the Gitea backup.
- On Kubernetes, `helm.sh/resource-policy: keep` on the PVC means `helm uninstall` does not remove it.

On Kubernetes the chart has no `replicas` value (the Deployment hardcodes one replica), so scale it with
`kubectl`. Once the pod is gone, copy the volume from a one-off pod that mounts the claim; with the release `orch`
in namespace `orch`. The block needs `kubectl` and `jq` on the host that runs it, and reads everything it mounts
from the server Deployment itself: its image, pull policy and pull secrets, so the helper is pulled the way the
server is; its claim name, so it mounts the claim the server really uses, also when
`server.persistence.existingClaim` names it; and its scheduling. Every read comes before the scale to 0, so a
missing tool or a failed read aborts while the server is still running:

```sh
(
set -e
# The helper runs the server's own image, so the cluster pulls it from the registry it already trusts
# (images.registry, images.pullSecrets) and with the server's pull policy (images.server.pullPolicy): an omitted
# policy would pull `Always` for a `:latest` tag, which fails where the server runs from a preloaded image.
# The image needs tar and sleep.
img=$(kubectl -n orch get deployment/orch-agent-orchestrator-server -o jsonpath='{.spec.template.spec.containers[0].image}')
pull=$(kubectl -n orch get deployment/orch-agent-orchestrator-server -o jsonpath='{.spec.template.spec.imagePullSecrets}')
claim=$(kubectl -n orch get deployment/orch-agent-orchestrator-server \
  -o jsonpath='{.spec.template.spec.volumes[?(@.name=="data")].persistentVolumeClaim.claimName}')
# The server pod's own scheduling and its container's pull policy, so the helper schedules where the server does
# (a tainted or dedicated node, or a node-local volume) and its image is pulled as the server's is. Only the fields
# the Deployment has are taken over: an absent pull policy must stay absent, since an empty one is not valid.
podspec=$(kubectl -n orch get deployment/orch-agent-orchestrator-server -o jsonpath='{.spec.template.spec}')
scheduling=$(echo "$podspec" | jq -c 'with_entries(select(.key == "nodeSelector" or .key == "tolerations" or .key == "affinity"))')
container=$(echo "$podspec" | jq -c '.containers[0] | {imagePullPolicy} | with_entries(select(.value != null))')
# `kubectl run` names its container after the pod and merges `--overrides` by container name, so the container
# here must be called `orch-server-volume-shell`: another name would add a second container that still runs the
# server's entrypoint. With the command in the override, the block passes no further arguments to `kubectl run`.
overrides=$(jq -c -n --argjson scheduling "$scheduling" --argjson container "$container" \
  --arg img "$img" --argjson pull "${pull:-[]}" --arg claim "$claim" '
  {"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":1000,"runAsGroup":1000,"fsGroup":1000,"fsGroupChangePolicy":"OnRootMismatch","seccompProfile":{"type":"RuntimeDefault"}},
    "imagePullSecrets": $pull,
    "containers":[{"name":"orch-server-volume-shell","image":$img,"command":["sleep","infinity"],"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}},
    "volumeMounts":[{"name":"data","mountPath":"/data","readOnly":true}]}],"volumes":[{"name":"data","persistentVolumeClaim":{"claimName":$claim}}]}}
  | .spec += $scheduling | .spec.containers[0] += $container'
)
kubectl -n orch scale deployment/orch-agent-orchestrator-server --replicas=0
kubectl -n orch wait --for=delete pod \
  -l app.kubernetes.io/name=agent-orchestrator,app.kubernetes.io/instance=orch,app.kubernetes.io/component=server --timeout=5m
# A stale helper from an earlier run must not be reused: its mount is not this run's.
kubectl -n orch delete pod orch-server-volume-shell --ignore-not-found --wait
kubectl -n orch run orch-server-volume-shell --image="$img" --restart=Never --overrides="$overrides"
kubectl -n orch wait --for=condition=Ready pod/orch-server-volume-shell --timeout=5m
archive="$HOME/orch-data-$(date +%F).tgz"
umask 077
status=0
# Written under a `.partial` name first: a copy that fails part-way leaves no file that looks like a backup.
kubectl -n orch exec orch-server-volume-shell -- tar czf - -C /data . > "$archive.partial" \
  && mv "$archive.partial" "$archive" || status=$?
kubectl -n orch delete pod orch-server-volume-shell --wait
[ "$status" -eq 0 ]
)
```

- The whole block runs in a subshell under `set -e`, so a failed step stops it and the block's status is that of
  the copy; it never ends the shell it is pasted into. Nothing is archived unless the reads from the Deployment,
  the scale to 0, the wait for the server pod to be gone, the helper pod's creation and its readiness all succeeded,
  and a helper pod left over from an earlier run is deleted first, so it is never reused. When the copy fails, the
  block still deletes the helper pod but keeps the server scaled to 0, and `orch-data-<date>.tgz.partial` stays
  behind for inspection; it is never renamed to the final name. Run
  `kubectl -n orch scale deployment/orch-agent-orchestrator-server --replicas=1` before you look into it, so the
  control plane is back up while you do, and delete the `.partial` file before you retry. When a step between the
  scale to 0 and the copy fails, the server stays scaled to 0 and no archive is written; scale it back to 1 the
  same way. The block does not scale the server back up after a successful copy either: run
  `kubectl -n orch scale deployment/orch-agent-orchestrator-server --replicas=1` once the archive is in place.
- The overrides JSON is built from the server Deployment's own image, pull policy, pull secrets, claim and
  scheduling, so a private registry, preloaded images, an `existingClaim` and a dedicated or tainted server node
  work without editing the block. Keep the container name `orch-server-volume-shell` and the `command` as they are.
- Change nothing in the overrides other than the values the block fills in, in every namespace. They do three
  things: they mount the server's claim at `/data` read-only, without which the pod has an empty `/data` and `tar`
  writes an empty archive that looks like a backup; they make the pod pass the `restricted` Pod Security Standard;
  and they give the pod the server's own `nodeSelector`, `tolerations` and `affinity`, so it schedules where the
  server does. Keep the security settings even where the namespace does not enforce them: the pod mounts the
  database and every attachment.
- The pod sleeps until it is deleted, so the copy may take as long as it needs; `kubectl exec` streams `tar`
  straight to the local file.
- The pod runs as uid 1000 like the server (`podSecurity.runAsUser`), so the files it reads are its own. Change
  the three ids together when you changed `podSecurity.*`.
- A CSI driver that supports snapshots can take a `VolumeSnapshot` of the claim instead of the tar, with the server
  scaled to 0 the same way; it then still needs a copy of the attachments where backups live.

## Network policies

- **Runner** (`runners.networkPolicy.enabled`): ingress only from the runner's own egress pods
  (`orch.role=egress`, `app.kubernetes.io/managed-by=orch-runner`, `orch.runner=<id>`) on the MCP and gateway
  ports. Sandbox pods are not listed: their per-run policy lets them reach only their egress pod, and their proxy
  env sends the MCP and gateway URLs through squid, so runner traffic always comes from an egress pod. Runner egress
  stays open (API server, orchestrator server, GitHub, model providers).
- **Sandbox baseline**: a deny-all policy for every `orch.role=sandbox` pod; policies are additive, so it only
  matters if a per-run policy is missing.
- **Server** (`server.networkPolicy.enabled`): ingress on 7800 from the chart's runner pods and `ingressFrom`. Egress stays
  open; task repositories with `copy: true` need github.com and the Gitea `url` from this pod, and room for a bare clone
  in its `/tmp`. Runners fetch task attachments from this pod on 7800 too (in-cluster runners connect to the Service,
  not the ingress), so that runner pod peer is needed for them.
- **Gitea** (`gitea.networkPolicy.enabled`): ingress on 3000 from the chart's server pod, its runner pods (runners'
  namespace and runner pod labels together, so sandbox and egress pods do not match) and
  `gitea.networkPolicy.ingressFrom`.

## Upgrading

- Upgrade the server before the Kubernetes runners: an older server drops a hello that advertises `kubernetes`.
- When the wire protocol changes, upgrade the server and **all** runners, bare-host ones included, together: see
  "Upgrading" in the [main README](../../../README.md#public-control-plane-m2).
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
# PVCs are kept, and so are Gitea's Secret and every namespace. Leftover sandbox objects of the runners, if any:
kubectl delete pod,service,secret,networkpolicy -n orch-runners -l app.kubernetes.io/managed-by=orch-runner
```

## Gitea (optional)

`gitea.enabled: true` adds a shared Gitea for flow artifacts and for repos without upstream write access (purpose and
workflows: [`deploy/gitea/README.md`](../../gitea/README.md)). It is the same pinned image
(`docker.gitea.com/gitea:1.24.5-rootless`) and the same `GITEA__*` settings and registration lockdown as the compose
project, except SSH, which is off: git runs over HTTP(S) only. Run one instance either way, not both. Everything
below assumes the release `orch` in namespace `orch`, Gitea in `orch-gitea`, and the site values in
`my-values.yaml`. Shorthand:

```sh
chart=deploy/helm/agent-orchestrator
kg="kubectl -n orch-gitea exec deploy/gitea -- gitea --config /etc/gitea/app.ini"
```

### Why it is part of this chart

Gitea lives in `templates/gitea/` rather than in a subchart:

- It shares `images.registry`, `images.pullSecrets`, `podSecurity` and the `ingress.className` fallback with the
  chart's own pods. A subchart only sees those through `global.*`, which would mean moving them for every user.
- Its namespace guard compares against `runners.namespace`, a parent-only value a subchart cannot read.
- Helm prints only the parent chart's `NOTES.txt`, so a subchart's install hints would never show.

Object names are fixed (`gitea`, `gitea-http`, `gitea-data`, `gitea-env`, `gitea-volume-shell`): Gitea has its own
namespace, and the fixed claim name lets this release adopt the volume of an older install ("Migration").

### Namespace

- `gitea.namespace` defaults to `<release namespace>-gitea`. The chart does not create it: create and label it as in
  "Namespace" above.
- **Never the runners' namespace.** The runners' Role reads Secrets, execs into pods and deletes pods in its whole
  namespace, so a runner pod would reach `gitea-secrets` and the data volume. The render fails when the two are
  equal, also with an empty `runners.list`, since a later upgrade can add runners.
- **The release namespace is allowed.** The chart has no Role for the server (the runners' Role is its only RBAC),
  and neither the server pod nor the Gitea pod mounts a service account token, so neither can read the other's
  Secret or exec into the other's pod. Network access is limited by each pod's own NetworkPolicy: the server admits
  runner pods and the ingress controller on 7800, Gitea admits the server, runner pods and the ingress controller on
  3000.
  What remains is people: anyone with namespace-wide RBAC there sees both the server's Secret (GitHub credentials,
  session secret) and `gitea-secrets`. Keep the default `<release namespace>-gitea` unless both audiences are the
  same.

### Configuration

Defaults and comments: `gitea` in [`values.yaml`](values.yaml); a complete example:
[`ci/gitea-values.yaml`](ci/gitea-values.yaml).

|Value|Effect|
|---|---|
|`gitea.namespace`|Namespace of all Gitea objects (above)|
|`gitea.server.domain`|Public host: `GITEA__server__DOMAIN`, Ingress host and TLS host|
|`gitea.server.rootUrl`|External URL (`ROOT_URL`); trailing slash, host must equal `gitea.server.domain`|
|`gitea.ingress.enabled`, `.className`, `.annotations`, `.tls.enabled`, `.tls.secretName`|Ingress; an empty `className` falls back to `ingress.className`|
|`gitea.persistence.size`, `.storageClass`|Data volume `gitea-data`; the class cannot change once the claim exists|
|`gitea.resources`|Requests `100m`/`256Mi`, limits `1` CPU/`1Gi` by default|
|`gitea.image.tag`|Pinned Gitea version, `-rootless` variant ("Upgrades")|
|`gitea.secrets.existingSecret`|Name of the Secret created out of band ("Install"); default `gitea-secrets`; the only key under `gitea.secrets`|
|`gitea.extraSettings`|Further non-secret `GITEA__<section>__<KEY>: "<value>"` settings|
|`gitea.networkPolicy.enabled`, `.ingressFrom`|Gitea's NetworkPolicy ("Network policies")|

- **Shared settings.** `images.registry` prefixes `gitea.image.repository` too (a mirror serves it as
  `<registry>docker.gitea.com/gitea`), `images.pullSecrets` applies to the Gitea pods, and they run as
  `podSecurity.runAsUser`/`runAsGroup` (1000 by default, the rootless image's user).
- **One replica only.** SQLite on a ReadWriteOnce volume: `replicas: 1` and `strategy: Recreate`, so an update has a
  short downtime. There is no replica, autoscaling or database setting.
- **Request body size.** Git pushes and LFS uploads are large single requests; the compose Caddy allows 2GB. For
  ingress-nginx set `nginx.ingress.kubernetes.io/proxy-body-size: 2g` in `gitea.ingress.annotations`; Traefik has no
  limit by default.
- **Pod hardening.** Non-root, read-only root filesystem, all capabilities dropped, RuntimeDefault seccomp, no
  service account token. Writable paths are the data volume (`/var/lib/gitea`), `/etc/gitea` (`app.ini`, rebuilt
  from the image template and environment on every start) and `/tmp`, both `emptyDir`.
- **Secrets come only from `gitea.secrets.existingSecret`.** The chart renders no Secret for Gitea, and the ConfigMap
  `gitea-env` holds only the managed settings and `extraSettings`. So the render fails for any other key under
  `gitea.secrets`, and for `extraSettings` that set a managed key (domain and URLs, ports, SSH, `INSTALL_LOCK`,
  registration and OpenID lockdown, Actions, mailer, LFS path, DB type), a secret the chart wires (`SECRET_KEY`,
  `INTERNAL_TOKEN`, `JWT_SECRET`, `LFS_JWT_SECRET`, also as `_URI`/`__FILE`), or anything whose setting name ends in
  `PASSWD`, `PASSWORD`, `SECRET`, `TOKEN` or `_KEY` (with or without `_URI`/`__FILE`). Connection strings with
  embedded passwords cannot be detected: keep them out too. A changed setting rolls the pod (`checksum/config`).
- The render also fails for an empty or `latest` `gitea.image.tag`, a `rootUrl` without trailing slash or with
  another host, an empty `existingSecret`, and the SSH-era values of the standalone chart 0.1.0
  (`gitea.service.ssh`, `gitea.server.sshDomain`, a `gitea.service.http.type` other than `ClusterIP`).

### Install

1. Create the namespace ("Namespace" above).
2. Create the Secret `gitea-secrets`. This keeps the values off disk and out of argv (bash, for `<(…)`):

   ```sh
   img=docker.gitea.com/gitea:1.24.5-rootless
   gen() { docker run --rm --network none --entrypoint gitea "$img" generate secret "$1"; }
   kubectl -n orch-gitea create secret generic gitea-secrets \
     --from-file=secret_key=<(gen SECRET_KEY) \
     --from-file=internal_token=<(gen INTERNAL_TOKEN) \
     --from-file=jwt_secret=<(gen JWT_SECRET) \
     --from-file=lfs_jwt_secret=<(gen LFS_JWT_SECRET)
   ```

   - Only the name and the four keys matter, so Sealed Secrets or External Secrets work too. Never commit a filled
     Secret manifest.
   - `secret_key` encrypts 2FA secrets and stored credentials in the DB: never regenerate it on an existing instance.
   - `SECRET_KEY` and `INTERNAL_TOKEN` reach Gitea as `*_URI=file:/run/secrets/gitea/…`, which Gitea reads itself;
     `JWT_SECRET` and `LFS_JWT_SECRET` through environment-to-ini's `__FILE` suffix, written into `app.ini` (an
     `emptyDir`) on every start.
   - Without the Secret the pod stays in `CreateContainerConfigError`.
3. TLS: a Secret `gitea-tls` in `orch-gitea`, or a cert-manager issuer in `gitea.ingress.annotations`.
4. Add the `gitea` block to `my-values.yaml` (start from [`ci/gitea-values.yaml`](ci/gitea-values.yaml)), review the
   rendered objects, then upgrade and wait:

   ```sh
   helm template orch $chart -n orch -f my-values.yaml | less
   helm upgrade --install orch $chart -n orch -f my-values.yaml
   kubectl -n orch-gitea rollout status deploy/gitea --timeout=10m
   curl -fsS https://git.example.com/api/healthz
   ```

5. Check that the secrets come from the Secret and survive a restart: the hash must be the same before and after.

   ```sh
   h() { kubectl -n orch-gitea exec deploy/gitea -- sh -c \
     "grep -E '^(SECRET_KEY_URI|INTERNAL_TOKEN_URI|JWT_SECRET|LFS_JWT_SECRET) *= *[^ ]' /etc/gitea/app.ini | sha256sum"; }
   h; kubectl -n orch-gitea rollout restart deploy/gitea && kubectl -n orch-gitea rollout status deploy/gitea; h
   ```

   `INSTALL_LOCK=true` skips the web installer, so nobody can claim the instance from the browser.

### Initial admin

```sh
$kg admin user create --admin --username <admin> --email <email> --random-password --must-change-password
```

The generated password is printed once. Log in at `gitea.server.rootUrl`, change it, then enable 2FA (Settings →
Security → Two-Factor Authentication). Registration is disabled; create further users the same way without
`--admin`, or from Site Administration → User Accounts.

### Agent credentials

Same model as compose ([`deploy/gitea/README.md#agent-credentials`](../../gitea/README.md#agent-credentials), with what
the token can reach): the server holds one token and hands it to runners for clone and push; sandboxes never see it.

1. Bot user: `$kg admin user create --username orch-bot --email orch-bot@<domain> --random-password`
2. As admin in the web UI: organization `orch`, a team (e.g. `runners`) with **Write** permission on **selected
   repositories only** and the right to create repositories (task scratch repositories and copies of upstream
   repositories), `orch-bot` in it, and only the repos flows need.
3. The server's token (scopes: [`deploy/gitea/README.md#server-token`](../../gitea/README.md#server-token)):

   ```sh
   $kg admin user generate-access-token --username orch-bot --token-name orch-server \
     --scopes write:repository,write:issue,write:organization --raw
   ```

   Put it under the key `gitea-token` in the server's Secret (`server.existingSecret`, or `server.secrets.giteaToken`).
4. In `my-values.yaml`, then `helm upgrade`:

   ```yaml
   server:
     config:
       gitea:
         url: https://git.example.com   # gitea.server.rootUrl
         org: orch
   ```

   With `server.existingSecret` and an unchanged config, restart the server pod to pick the token up ("Upgrading").

Runners need no Gitea credential of their own. Only for manual pushes from a `local_path` clone on a bare-host runner,
see "Manual pushes from a runner host" in [`deploy/gitea/README.md`](../../gitea/README.md#manual-pushes-from-a-runner-host-optional).

### Git access (HTTP only)

- Clone and push over `https://<gitea.server.domain>/<owner>/<repo>.git` through the Ingress; runs use
  `server.config.gitea.url`. The chart's server and runner pods can also reach
  `http://gitea-http.<gitea namespace>.svc.cluster.local:3000` (`helm install` prints both), but that URL is no good as
  `server.config.gitea.url` ("GitHub App").
- SSH is off: `GITEA__server__START_SSH_SERVER=false` keeps the built-in SSH server from starting, and
  `GITEA__server__DISABLE_SSH=true` hides SSH clone URLs. Both are managed settings, so `extraSettings` cannot turn
  SSH back on.
- The only Service, `gitea-http`, is `ClusterIP` and not configurable: no LoadBalancer or NodePort, no dedicated IP.

### Runner network reachability

- The server pod and the runners of this chart must reach `server.config.gitea.url`, so from inside the cluster through
  the Ingress. Check it in a pod of each (the images have no `curl`); it must print 200:

  ```sh
  bun -e 'console.log((await fetch("https://<gitea.server.domain>/api/healthz", { redirect: "manual" })).status)'
  ```

- Gitea's NetworkPolicy also admits these pods directly on 3000, never sandbox or egress pods in the runners'
  namespace.
- Bare-host runners reach Gitea only at `gitea.server.rootUrl`, through the Ingress. If the instance is not meant to
  be public, limit the Ingress to runner hosts, the cluster's own egress addresses, admins and reviewers (e.g.
  ingress-nginx `nginx.ingress.kubernetes.io/whitelist-source-range`).
- Sandboxes never reach Gitea: clone and push happen in the runner, as with compose
  ([`deploy/gitea/README.md#runner-network-reachability`](../../gitea/README.md#runner-network-reachability)).

### Backups and restore

The PVC `gitea-data` holds repos, the SQLite DB and LFS objects; the Secret `gitea-secrets` holds `secret_key`,
without which the DB cannot decrypt 2FA secrets and stored credentials. Back both up together and treat backups as
secrets (a mode 0700 directory outside the repository checkout, files at 0600). `app.ini` is not backed up; it is
rebuilt from the chart's settings on every start.

The helper pod `gitea-volume-shell` mounts the volume for tar. It is rendered from the chart but never part of the
release, and carries its namespace, so `kubectl apply` needs no `-n`:

- Never set `gitea.volumeShell.enabled` in `helm upgrade`: the pod would run next to Gitea on the ReadWriteOnce
  volume, which several pods on the same node can mount.
- Do not run `helm upgrade` while Gitea is scaled to 0: it sets `replicas` back to 1 and starts Gitea next to the
  helper pod.

Cold backup (consistent for SQLite):

```sh
ns=orch-gitea
shell() { helm template orch $chart -n orch -f my-values.yaml --set gitea.namespace=$ns \
  --show-only templates/gitea/volume-shell.yaml --set gitea.volumeShell.enabled=true; }
backup="$HOME/backups/gitea/$(date +%F)"
install -d -m 0700 "$backup"
kubectl -n $ns scale deploy/gitea --replicas=0
kubectl -n $ns wait --for=delete pod -l app.kubernetes.io/name=gitea --timeout=5m
shell | kubectl apply -f -
kubectl -n $ns wait --for=condition=Ready pod/gitea-volume-shell --timeout=5m
(
  umask 077
  kubectl -n $ns exec gitea-volume-shell -- tar czf - -C /var/lib/gitea . > "$backup/gitea-data.tgz"
  for k in secret_key internal_token jwt_secret lfs_jwt_secret; do
    kubectl -n $ns get secret gitea-secrets -o "jsonpath={.data.$k}" | base64 -d > "$backup/$k"
  done
)
kubectl -n $ns delete pod gitea-volume-shell --wait
kubectl -n $ns scale deploy/gitea --replicas=1
```

- With a CSI driver that supports snapshots, a `VolumeSnapshot` of `gitea-data` taken while scaled to 0 replaces the
  tar step (still save the Secret).
- Online alternative, `gitea dump` (repos, DB, `app.ini`; not the Secret, so the block saves its keys too). The dump
  is removed from the volume only after both copies succeeded:

  ```sh
  backup="$HOME/backups/gitea/dump-$(date +%F)"
  install -d -m 0700 "$backup" && (
    set -o pipefail
    umask 077
    for k in secret_key internal_token jwt_secret lfs_jwt_secret; do
      kubectl -n orch-gitea get secret gitea-secrets -o "jsonpath={.data.$k}" | base64 -d > "$backup/$k" || exit 1
    done
    $kg dump --file /var/lib/gitea/gitea-dump.zip &&
      kubectl -n orch-gitea exec deploy/gitea -- cat /var/lib/gitea/gitea-dump.zip > "$backup/gitea-dump.zip"
  ) && kubectl -n orch-gitea exec deploy/gitea -- rm /var/lib/gitea/gitea-dump.zip
  ```

Restore a cold backup (empties the volume first; `ns` and `shell` as above):

```sh
backup="$HOME/backups/gitea/<date>"
kubectl -n $ns scale deploy/gitea --replicas=0
kubectl -n $ns wait --for=delete pod -l app.kubernetes.io/name=gitea --timeout=5m
kubectl -n $ns delete secret gitea-secrets --ignore-not-found
kubectl -n $ns create secret generic gitea-secrets \
  --from-file=secret_key="$backup/secret_key" --from-file=internal_token="$backup/internal_token" \
  --from-file=jwt_secret="$backup/jwt_secret" --from-file=lfs_jwt_secret="$backup/lfs_jwt_secret"
shell | kubectl apply -f -
kubectl -n $ns wait --for=condition=Ready pod/gitea-volume-shell --timeout=5m
kubectl -n $ns exec gitea-volume-shell -- find /var/lib/gitea -mindepth 1 -delete
kubectl -n $ns exec -i gitea-volume-shell -- tar xzpf - -C /var/lib/gitea < "$backup/gitea-data.tgz"
kubectl -n $ns delete pod gitea-volume-shell --wait
kubectl -n $ns scale deploy/gitea --replicas=1
```

On a new cluster, install first ("Install", with the Secret from the backup instead of generated values), then
restore. Start it with the **same or a newer** image tag than the backup was taken with.

### Upgrades

1. Read the release notes of every version between the pinned and the target tag for breaking changes
   (https://github.com/go-gitea/gitea/releases).
2. Take a cold backup (above).
3. Bump the tag (keep the `-rootless` suffix): per site with `gitea.image.tag` in `my-values.yaml`, or the default in
   [`values.yaml`](values.yaml) together with [`deploy/gitea/compose.yml`](../../gitea/compose.yml). Then:

   ```sh
   helm upgrade orch $chart -n orch -f my-values.yaml
   kubectl -n orch-gitea rollout status deploy/gitea --timeout=15m
   kubectl -n orch-gitea logs -f deploy/gitea
   ```

   DB migrations run before the server answers; the startup probe allows about 10 minutes.

Gitea cannot downgrade. `helm rollback` alone only restores the old image against the already migrated DB; to roll
back, restore the backup and start it with the old tag.

### Uninstall

`gitea.enabled: false` followed by `helm upgrade`, or `helm uninstall orch -n orch`, removes the Deployment,
Service, Ingress, ConfigMap and NetworkPolicy. The PVC `gitea-data` stays (`helm.sh/resource-policy: keep`), and so
do the Secret `gitea-secrets` and the namespace, which the chart never manages; enabling Gitea again in the same
release and namespace picks up the same data. To wipe the instance, delete them by hand:

```sh
kubectl -n orch-gitea delete pvc gitea-data
kubectl -n orch-gitea delete secret gitea-secrets
```

### Migration

This chart, from version 0.2.0, replaces the standalone `gitea` chart (`deploy/gitea/helm/gitea`, chart versions
0.1.0 and 0.2.0, installed as its own Helm release) and the earlier Kustomize manifests (`deploy/gitea/kubernetes/`).
Both used the namespace `gitea`; the steps assume the documented release name `gitea`, so the claim is `gitea-data`.
These steps never delete the old PVC, the Secret
`gitea-secrets` or the namespace: remove them yourself, if at all, once the new instance is verified and the backup
is stored.

There are two paths. Both keep `gitea-data`'s content and `gitea-secrets`:

- **A: keep the namespace.** Set `gitea.namespace: gitea`; this release adopts the existing PVC and uses the existing
  Secret and TLS Secret. Needs the claim to be named `gitea-data`.
- **B: move to a new namespace** (default `orch-gitea`) by backup and restore. Works for any claim name.

1. **Site values.** Move the old settings into the `gitea` block of `my-values.yaml`:

   |Old (standalone chart)|Old (Kustomize overlay)|New|
   |---|---|---|
   |`server.domain`, `server.rootUrl`|`gitea.env`: `GITEA__server__DOMAIN`, `ROOT_URL`|`gitea.server.domain`, `gitea.server.rootUrl`|
   |`image.tag`|`kustomization.yaml`: `images:` `newTag`|`gitea.image.tag`|
   |`image.repository`|`kustomization.yaml`: `images:` `newName`|`gitea.image.repository` (Gitea only)|
   |`imagePullSecrets`|—|`images.pullSecrets` (shared with the chart's other pods)|
   |`secrets.existingSecret`|(always `gitea-secrets`)|`gitea.secrets.existingSecret`|
   |`extraSettings`|`gitea.env`: any other `GITEA__*` entry|`gitea.extraSettings` (the render rejects managed and secret keys)|
   |`persistence.*`|`pvc-patch.yaml`|`gitea.persistence.*`|
   |`resources`|a resources patch|`gitea.resources`|
   |`ingress.*`|`ingress-patch.yaml`|`gitea.ingress.*` (an empty `className` now falls back to `ingress.className`)|
   |`service.http.port`, `.annotations`|—|`gitea.service.http.*`|
   |`service.ssh`, `server.sshDomain` (0.1.0)|`GITEA__server__SSH_DOMAIN`, `SSH_PORT`, `service-ssh-patch.yaml`|nothing: SSH is removed|
   |`volumeShell`|—|never set|

   - Set `gitea.image.tag` to the tag the instance runs now (`kubectl -n gitea get deploy/gitea
     -o jsonpath='{.spec.template.spec.containers[0].image}'`), or a newer one after reading "Upgrades". Gitea cannot
     run on a DB a newer version has already migrated.
   - `images.registry` is optional and shared: a prefix for every image of this chart (server, runner, egress and
     Gitea), not a Gitea setting. With it set, `gitea.image.repository` is written without that prefix (e.g.
     `images.registry: registry.example.com/` and `gitea.image.repository: mirror/gitea`); with it empty, put the
     full mirror path into `gitea.image.repository`.
   - Set `gitea.persistence.size` to at least the claim's current size, and `storageClass` to `""` or the claim's
     current class (`kubectl -n gitea get pvc gitea-data`): a claim cannot shrink or change class.
   - Path A: `gitea.namespace: gitea`. Check that it renders and that `image:` and every `GITEA__*` value match the
     running Deployment and its ConfigMap: `helm template orch $chart -n orch -f my-values.yaml | less`.

2. **Cold backup** of the old instance, whichever path. The helper pod of this chart works on the old claim (same
   name); render it into the old namespace:

   ```sh
   ns=gitea
   shell() { helm template orch $chart -n orch -f my-values.yaml --set gitea.namespace=$ns \
     --show-only templates/gitea/volume-shell.yaml --set gitea.volumeShell.enabled=true; }
   ```

   then run the "Cold backup" block from `backup=…` on. For a claim with another name, add
   `| sed 's/claimName: gitea-data/claimName: <claim>/'` to `shell` and take path B. Leave the old Deployment scaled
   to 0 afterwards (skip the block's last line).

3. **Remove the old objects, except the PVC, the Secrets and the namespace.** The old Deployment's selector is
   immutable and its Ingress claims the same host, so neither can stay.
   - Kustomize install: **never run `kubectl delete -k`** on the old overlay (it deletes the PVC and the namespace).
     Delete by name:

     ```sh
     kubectl -n gitea delete deploy/gitea svc/gitea-http svc/gitea-ssh ingress/gitea --ignore-not-found
     kubectl -n gitea get configmap -o name | grep '^configmap/gitea-env-' | xargs -r kubectl -n gitea delete
     ```

   - Separate Helm release `gitea`: first check that its stored manifest keeps the PVC:

     ```sh
     helm get manifest gitea -n gitea | awk '/^kind: PersistentVolumeClaim/{p=1} /^---/{p=0} p' \
       | grep -q 'helm.sh/resource-policy: keep' && echo keep || echo NO-KEEP
     ```

     - `keep`: `helm uninstall gitea -n gitea`. It deletes the Deployment, the Services, the Ingress and the
       ConfigMap and leaves the PVC.
     - `NO-KEEP`: **do not run `helm uninstall`**, it would delete the PVC. Delete the objects by name, then the
       release's records (`gitea-secrets` was created by hand and carries none of these labels, so the selector
       cannot match it; check with the `get` first):

       ```sh
       kubectl -n gitea delete deploy/gitea svc/gitea-http svc/gitea-ssh ingress/gitea configmap/gitea-env --ignore-not-found
       kubectl -n gitea get secret -l owner=helm,name=gitea
       kubectl -n gitea delete secret -l owner=helm,name=gitea
       ```

   - **SSH access is removed, not moved** (Kustomize and chart 0.1.0): deleting `svc/gitea-ssh` releases its
     LoadBalancer address. Remove the SSH host's DNS record and firewall rules, and switch remotes on runner hosts
     and admin machines to HTTPS (`git remote set-url gitea https://git.example.com/<owner>/<repo>.git`). Users' SSH
     keys stay in the DB, unused.

4. **Path A.** Let this release adopt the PVC, then upgrade with `gitea.namespace: gitea`:

   ```sh
   kubectl -n gitea label pvc gitea-data app.kubernetes.io/managed-by=Helm --overwrite
   kubectl -n gitea annotate pvc gitea-data meta.helm.sh/release-name=orch meta.helm.sh/release-namespace=orch --overwrite
   kubectl label namespace gitea pod-security.kubernetes.io/enforce-version=latest --overwrite
   helm upgrade orch $chart -n orch -f my-values.yaml
   kubectl -n gitea rollout status deploy/gitea --timeout=10m
   ```

   The old namespace's `warn` label is harmless; `enforce=restricted` must already be set (it was in the old docs).

5. **Path B.** Create `orch-gitea` ("Namespace") and its TLS Secret if cert-manager does not issue it, then
   `gitea-secrets` from the backup of step 2 (the `kubectl create secret` line of "Restore a cold backup", with
   `ns=orch-gitea`). Then "Install" step 4 with the default `gitea.namespace`, followed by "Restore a cold backup"
   with `ns=orch-gitea` (`shell` reads `$ns` when called) and that backup.

6. Check `curl -fsS https://git.example.com/api/healthz`, a login and a clone. Bare-host runners keep using the
   public URL; runners of this chart can switch to the in-cluster one ("Agent credentials").
