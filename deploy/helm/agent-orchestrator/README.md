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

`server.config.matrix` (`homeserverUrl`, `allowedUsers`, …) runs the Matrix bot; its settings and commands are in the main
README, "Matrix control". To use the assistant from a room with `auth.mode: github`, set `assistantUser` to the GitHub login
whose assistant it is. Everyone in `allowedUsers` acts as that user in the room:

```yaml
server:
  config:
    matrix:
      homeserverUrl: https://matrix.example.com
      allowedUsers: ["@you:example.com"]
      assistantUser: octocat
```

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

## Sandbox resources

`runners.defaults.sandbox.resources` sizes the pods a runner starts per run; a value is request and limit alike:

|Key|Pod|`cpu`|`memory`|
|---|---|---|---|
|`egress`|squid egress proxy of every run|`250m`|`512Mi`|
|`sandbox`|sandbox of every run except managers and assistants|`1`|`2Gi`|
|`manager`|sandbox of task manager and assistant runs|`500m`|`1Gi`|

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
  manager or an assistant 750m and 1.5Gi. A runner with the default `maxConcurrentJobs: 2`, `maxManagers: 1` and
  `maxAssistants: 2` so needs up to 4.75 CPU and 9.5Gi, plus the runner pod itself and whatever flows set above the default. A quota on CPU or memory also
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
  in its `/tmp`.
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
