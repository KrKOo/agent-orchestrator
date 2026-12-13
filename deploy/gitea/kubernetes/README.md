# Shared Gitea on Kubernetes

Kustomize manifests for the shared Gitea described in [`../README.md`](../README.md): same pinned image
(`docker.gitea.com/gitea:1.24.5-rootless`), uid/gid 1000, `GITEA__*` settings and registration lockdown as the
compose project. Use one or the other for an instance, not both.

```
kubernetes/
  base/                       Deployment, PVC, Services, Ingress, settings (gitea.env); site-independent
  overlays/production/        template for a site: namespace, hosts, ingress class/TLS, SSH exposure, storage
  gitea-secrets.example.yaml  Secret template (never committed filled; not referenced by any kustomization)
  volume-shell.yaml           helper pod for cold backup and restore
```

All commands run from the repository root. Shorthand used below:

```sh
kg="kubectl -n gitea exec deploy/gitea -- gitea --config /etc/gitea/app.ini"
```

## Prerequisites

- `kubectl` ≥ 1.27 (bundled kustomize v5; the overlay's `replacements` need kustomize ≥ 4.1).
- An ingress controller, and either a TLS secret in the namespace or cert-manager.
- A default StorageClass, or an explicit `storageClassName` in `pvc-patch.yaml`.
- For SSH: a LoadBalancer implementation (cloud, MetalLB, …) or reachable node ports.
- Docker on the admin machine, to generate the secrets with the pinned image.

## Configuration

Everything site-specific is in the overlay:

|Setting|File|
|---|---|
|Public host (also Ingress host and TLS host, via `replacements`)|`gitea.env`: `GITEA__server__DOMAIN`|
|External URL, trailing slash, same host|`gitea.env`: `GITEA__server__ROOT_URL`|
|Host in SSH clone URLs (the SSH LoadBalancer may need its own DNS name)|`gitea.env`: `GITEA__server__SSH_DOMAIN`|
|Port in SSH clone URLs, must equal the `gitea-ssh` Service port (or `nodePort`)|`gitea.env`: `GITEA__server__SSH_PORT`|
|Ingress class, TLS secret name, cert-manager issuer, body size|`ingress-patch.yaml`|
|SSH exposure (LoadBalancer or NodePort), port, allowed source ranges|`service-ssh-patch.yaml`|
|Volume size, StorageClass|`pvc-patch.yaml`|
|Namespace (also in `namespace.yaml`)|`kustomization.yaml`: `namespace`|
|Image tag|`kustomization.yaml`: `images` (commented example)|

Other `GITEA__*` settings can be added to the overlay's `gitea.env`; they are merged over `base/gitea.env`, and a
changed value rolls the pod (the ConfigMap name carries a content hash).

- **One replica only.** SQLite on a ReadWriteOnce volume: the Deployment uses `replicas: 1` and `strategy: Recreate`
  (the old pod stops before the new one starts), so an update has a short downtime. Never scale it above 1 and do not
  add an HPA. Running several replicas needs an external database (Postgres) and shared storage, a separate change.
- **Request body size.** Git pushes and LFS uploads are large single requests; the compose Caddy allows 2GB. Raise
  your controller's limit: ingress-nginx `nginx.ingress.kubernetes.io/proxy-body-size: 2g` (commented in
  `ingress-patch.yaml`); Traefik has no limit by default; other controllers have their own setting.
- **Resources.** Requests `100m`/`256Mi`, limits `1` CPU/`1Gi`. Raise them with a patch in the overlay, e.g. a
  `resources-patch.yaml` listed under `patches:`:

  ```yaml
  apiVersion: apps/v1
  kind: Deployment
  metadata:
    name: gitea
  spec:
    template:
      spec:
        containers:
          - name: gitea
            resources:
              limits:
                memory: 2Gi
  ```

- **Pod hardening.** Non-root uid 1000, read-only root filesystem, all capabilities dropped, no service account
  token; the namespace enforces the `restricted` Pod Security Standard. Writable paths are only the data volume
  (`/var/lib/gitea`), `/etc/gitea` (`app.ini`, rebuilt from the image template and environment on every start) and
  `/tmp`, both `emptyDir`.

## Install

1. Copy the overlay and edit it (table above). Keep the copy at the same depth (`overlays/<site>`) so `../../base`
   resolves; an overlay kept outside this repository points `resources` at a path or git URL of `base` instead.

   ```sh
   cp -r deploy/gitea/kubernetes/overlays/production deploy/gitea/kubernetes/overlays/<site>
   ```

   Check the result: `kubectl kustomize deploy/gitea/kubernetes/overlays/<site>`.

2. Create the namespace (with its Pod Security labels):

   ```sh
   kubectl apply -f deploy/gitea/kubernetes/overlays/<site>/namespace.yaml
   ```

3. Create the Secret `gitea-secrets`. This keeps the values off disk and out of argv (bash, for `<(…)`):

   ```sh
   img=docker.gitea.com/gitea:1.24.5-rootless
   gen() { docker run --rm --network none --entrypoint gitea "$img" generate secret "$1"; }
   kubectl -n gitea create secret generic gitea-secrets \
     --from-file=secret_key=<(gen SECRET_KEY) \
     --from-file=internal_token=<(gen INTERNAL_TOKEN) \
     --from-file=jwt_secret=<(gen JWT_SECRET) \
     --from-file=lfs_jwt_secret=<(gen LFS_JWT_SECRET)
   ```

   - Only the name and the four keys matter, so Sealed Secrets or External Secrets work too
     (`gitea-secrets.example.yaml` shows the shape). Never commit a filled copy.
   - `secret_key` encrypts 2FA secrets and stored credentials in the DB: never regenerate it on an existing instance.
   - Without the Secret the pod stays in `CreateContainerConfigError`.

4. Apply and wait:

   ```sh
   kubectl apply -k deploy/gitea/kubernetes/overlays/<site>
   kubectl -n gitea rollout status deploy/gitea --timeout=10m
   curl -fsS https://git.example.com/api/healthz
   ```

5. Check that the secrets come from the Secret and survive a restart: the hash must be the same before and after.

   ```sh
   h() { kubectl -n gitea exec deploy/gitea -- sh -c \
     "grep -E '^(SECRET_KEY_URI|INTERNAL_TOKEN_URI|JWT_SECRET|LFS_JWT_SECRET) *= *[^ ]' /etc/gitea/app.ini | sha256sum"; }
   h; kubectl -n gitea rollout restart deploy/gitea && kubectl -n gitea rollout status deploy/gitea; h
   ```

   `INSTALL_LOCK=true` skips the web installer, so nobody can claim the instance from the browser.

## Initial admin

```sh
$kg admin user create --admin --username <admin> --email <email> --random-password --must-change-password
```

The generated password is printed once. Log in at `GITEA__server__ROOT_URL`, change it, then enable 2FA
(Settings → Security → Two-Factor Authentication). Registration is disabled; create further users the same way
without `--admin`, or from Site Administration → User Accounts.

## Agent credentials

Same model as compose ([`../README.md#agent-credentials`](../README.md#agent-credentials)): runs never see a
Gitea credential; tokens live on runner hosts only.

1. Bot user: `$kg admin user create --username orch-bot --email orch-bot@<domain> --random-password`
2. As admin in the web UI: organization `orch`, a team (e.g. `runners`) with **Write** permission on **selected
   repositories only**, `orch-bot` in it, and only the repos the runners need.
3. One token per runner host:

   ```sh
   $kg admin user generate-access-token --username orch-bot --token-name runner-<host> \
     --scopes write:repository --raw
   ```

4. Store it in the host-side git credential store of the runner user, never inside a sandbox: step 4 of
   [`../README.md#agent-credentials`](../README.md#agent-credentials).

## SSH

- Clients connect to the `gitea-ssh` Service (LoadBalancer or NodePort, `service-ssh-patch.yaml`) on
  `GITEA__server__SSH_PORT`; Gitea's built-in SSH server listens on 2222 in the pod and runs as non-root. Clone URLs
  in the UI use `SSH_DOMAIN` and `SSH_PORT`, so point DNS for `SSH_DOMAIN` at the LoadBalancer address
  (`kubectl -n gitea get svc gitea-ssh`).
- Host keys are generated on first start under `/var/lib/gitea/data/ssh` on the PVC, so they survive restarts and
  are part of the backup.
- An Ingress cannot carry SSH. Without a LoadBalancer or reachable node ports, clone and push over HTTPS through the
  Ingress instead.
- `loadBalancerSourceRanges` is enforced by most cloud LoadBalancers; check yours (some need
  `externalTrafficPolicy: Local` to see client addresses, MetalLB ignores the field), otherwise firewall the port.

## Runner network reachability

- Runners are bare hosts outside the cluster. They reach Gitea at `GITEA__server__ROOT_URL` through the Ingress,
  and over SSH through the `gitea-ssh` Service. Limit SSH to runner hosts and admins with
  `loadBalancerSourceRanges`, and the Ingress too if the instance is not meant to be public (e.g. ingress-nginx
  `nginx.ingress.kubernetes.io/whitelist-source-range`).
- Check from each runner host: `curl -fsS https://git.example.com/api/healthz`.
- Sandboxes never reach Gitea; clone and push happen on the host, as with compose
  ([`../README.md#runner-network-reachability`](../README.md#runner-network-reachability)).

## Persistence and backups

The PVC `gitea-data` holds repos, the SQLite DB, LFS objects and SSH host keys. The Secret `gitea-secrets` holds
`secret_key`, without which the DB cannot decrypt 2FA secrets and stored credentials: back both up together and
treat backups as secrets (a mode 0700 directory outside the repository checkout, files at 0600). `app.ini` is not
backed up; it is rebuilt from the manifests on every start.

Cold backup (consistent for SQLite):

```sh
backup="$HOME/backups/gitea/$(date +%F)"
install -d -m 0700 "$backup"
kubectl -n gitea scale deploy/gitea --replicas=0
kubectl -n gitea wait --for=delete pod -l app.kubernetes.io/name=gitea --timeout=5m
kubectl -n gitea apply -f deploy/gitea/kubernetes/volume-shell.yaml
kubectl -n gitea wait --for=condition=Ready pod/gitea-volume-shell --timeout=5m
(
  umask 077
  kubectl -n gitea exec gitea-volume-shell -- tar czf - -C /var/lib/gitea . > "$backup/gitea-data.tgz"
  for k in secret_key internal_token jwt_secret lfs_jwt_secret; do
    kubectl -n gitea get secret gitea-secrets -o "jsonpath={.data.$k}" | base64 -d > "$backup/$k"
  done
)
kubectl -n gitea delete pod gitea-volume-shell --wait
kubectl -n gitea scale deploy/gitea --replicas=1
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
      kubectl -n gitea get secret gitea-secrets -o "jsonpath={.data.$k}" | base64 -d > "$backup/$k" || exit 1
    done
    $kg dump --file /var/lib/gitea/gitea-dump.zip &&
      kubectl -n gitea exec deploy/gitea -- cat /var/lib/gitea/gitea-dump.zip > "$backup/gitea-dump.zip"
  ) && kubectl -n gitea exec deploy/gitea -- rm /var/lib/gitea/gitea-dump.zip
  ```

Restore a cold backup (empties the volume first):

```sh
backup="$HOME/backups/gitea/<date>"
kubectl -n gitea scale deploy/gitea --replicas=0
kubectl -n gitea wait --for=delete pod -l app.kubernetes.io/name=gitea --timeout=5m
kubectl -n gitea delete secret gitea-secrets --ignore-not-found
kubectl -n gitea create secret generic gitea-secrets \
  --from-file=secret_key="$backup/secret_key" --from-file=internal_token="$backup/internal_token" \
  --from-file=jwt_secret="$backup/jwt_secret" --from-file=lfs_jwt_secret="$backup/lfs_jwt_secret"
kubectl -n gitea apply -f deploy/gitea/kubernetes/volume-shell.yaml
kubectl -n gitea wait --for=condition=Ready pod/gitea-volume-shell --timeout=5m
kubectl -n gitea exec gitea-volume-shell -- find /var/lib/gitea -mindepth 1 -delete
kubectl -n gitea exec -i gitea-volume-shell -- tar xzpf - -C /var/lib/gitea < "$backup/gitea-data.tgz"
kubectl -n gitea delete pod gitea-volume-shell --wait
kubectl -n gitea scale deploy/gitea --replicas=1
```

On a new cluster, install first (namespace, `kubectl apply -k`), then restore. Start it with the **same or a newer**
image tag than the backup was taken with.

## Upgrades

1. Read the release notes of every version between the pinned and the target tag for breaking changes
   (https://github.com/go-gitea/gitea/releases).
2. Take a cold backup (above).
3. Bump the tag (keep the `-rootless` suffix): in `base/deployment.yaml` (and `volume-shell.yaml`,
   `../compose.yml`), or per site with `images:` in the overlay's `kustomization.yaml`. Then:

   ```sh
   kubectl apply -k deploy/gitea/kubernetes/overlays/<site>
   kubectl -n gitea rollout status deploy/gitea --timeout=15m
   kubectl -n gitea logs -f deploy/gitea
   ```

   DB migrations run before the server answers; the startup probe allows about 10 minutes.

Gitea cannot downgrade. To roll back, restore the backup and start it with the old tag.

## Workflows

Publishing outputs and working on repos without upstream write access work exactly as described in
[`../README.md#workflows`](../README.md#workflows); only the Gitea URL differs.
