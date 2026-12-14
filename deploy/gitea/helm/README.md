# Shared Gitea on Kubernetes (Helm)

Helm chart for the shared Gitea described in [`../README.md`](../README.md): same pinned image
(`docker.gitea.com/gitea:1.24.5-rootless`), uid/gid 1000, `GITEA__*` settings and registration lockdown as the
compose project. Use one or the other for an instance, not both.

```
helm/
  gitea/                          the chart: Deployment, PVC, Services, Ingress, settings ConfigMap
  values-production.example.yaml  starting point for a site values file (kept outside the repository)
  gitea-secrets.example.yaml      Secret template (never committed filled; the chart never creates the Secret)
```

All commands run from the repository root, with the release named `gitea` in namespace `gitea`. Shorthand used below:

```sh
kg="kubectl -n gitea exec deploy/gitea -- gitea --config /etc/gitea/app.ini"
```

## Prerequisites

- Helm ≥ 3.10 and `kubectl`; Kubernetes ≥ 1.25 (Pod Security admission). `helm template` checks the chart's
  `kubeVersion` against Helm's built-in default when it does not contact a cluster; that default is ≥ 1.25 only
  from Helm 3.10 on, so older versions refuse to render the chart (including the backup helper pod).
- An ingress controller, and either a TLS secret in the namespace or cert-manager.
- A default StorageClass, or `persistence.storageClass`.
- For SSH: a LoadBalancer implementation (cloud, MetalLB, …) or reachable node ports.
- Docker on the admin machine, to generate the secrets with the pinned image.

## Configuration

Site settings go into a values file kept outside the repository, copied from `values-production.example.yaml`.
Defaults and comments: [`gitea/values.yaml`](gitea/values.yaml).

|Value|Effect|
|---|---|
|`server.domain`|Public host: `GITEA__server__DOMAIN`, Ingress host and TLS host|
|`server.rootUrl`|External URL (`ROOT_URL`); trailing slash, host must equal `server.domain`|
|`server.sshDomain`|Host in SSH clone URLs (`SSH_DOMAIN`); empty means `server.domain`. The SSH LoadBalancer may need its own DNS name|
|`service.ssh.type`, `.port`, `.nodePort`|SSH exposure: `ClusterIP`, `LoadBalancer` or `NodePort`. Clone URLs (`SSH_PORT`) show `nodePort` for `NodePort`, else `port`|
|`service.ssh.loadBalancerSourceRanges`, `.externalTrafficPolicy`, `.annotations`|Who may connect to SSH; LoadBalancer specifics|
|`ingress.enabled`, `.className`, `.annotations`, `.tls.enabled`, `.tls.secretName`|Ingress class, cert-manager issuer, body size, TLS secret|
|`persistence.size`, `.storageClass`|Data volume; the class cannot change once the claim exists|
|`resources`|Requests `100m`/`256Mi`, limits `1` CPU/`1Gi` by default|
|`image.tag`|Pinned Gitea version, `-rootless` variant ("Upgrades")|
|`secrets.existingSecret`|Name of the Secret created out of band ("Install"); default `gitea-secrets`|
|`extraSettings`|Further non-secret `GITEA__<section>__<KEY>: "<value>"` settings|

- **One replica only.** SQLite on a ReadWriteOnce volume: the Deployment uses `replicas: 1` and `strategy: Recreate`
  (the old pod stops before the new one starts), so an update has a short downtime. The chart has no replica,
  autoscaling or database setting; never scale it above 1. Several replicas need an external database (Postgres)
  and shared storage, a separate change.
- **Request body size.** Git pushes and LFS uploads are large single requests; the compose Caddy allows 2GB. Raise
  your controller's limit with `ingress.annotations`: ingress-nginx `nginx.ingress.kubernetes.io/proxy-body-size: 2g`
  (commented in the example); Traefik has no limit by default; other controllers have their own setting.
- **Pod hardening.** Non-root uid 1000, read-only root filesystem, all capabilities dropped, RuntimeDefault seccomp,
  no service account token; the namespace enforces the `restricted` Pod Security Standard ("Install"). Writable
  paths are only the data volume (`/var/lib/gitea`), `/etc/gitea` (`app.ini`, rebuilt from the image template and
  environment on every start) and `/tmp`, both `emptyDir`.
- **`extraSettings`** are for non-secret settings only, since they land in a ConfigMap. The render fails when they
  set a key the chart manages (domain and URLs, ports, `INSTALL_LOCK`, registration and OpenID lockdown, Actions,
  mailer, LFS path, DB type) or a secret (`SECRET_KEY`, `INTERNAL_TOKEN`, `JWT_SECRET`, `LFS_JWT_SECRET`, also as
  `_URI`/`__FILE`). A changed value rolls the pod (`checksum/config` annotation).
- The render also fails for an empty or `latest` `image.tag`, a `rootUrl` without trailing slash or with another
  host, `NodePort` without `nodePort`, and an empty `secrets.existingSecret`.

## Install

1. Create the namespace with its Pod Security labels. The chart does not manage the Namespace, so it stays when the
   release is uninstalled:

   ```sh
   kubectl create namespace gitea
   kubectl label namespace gitea \
     pod-security.kubernetes.io/enforce=restricted pod-security.kubernetes.io/warn=restricted
   ```

2. Create the Secret `gitea-secrets`. This keeps the values off disk and out of argv (bash, for `<(…)`):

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
   - How they reach Gitea: `SECRET_KEY` and `INTERNAL_TOKEN` as `*_URI=file:/run/secrets/gitea/…`, which Gitea reads
     itself. `JWT_SECRET` and `LFS_JWT_SECRET` through environment-to-ini's `__FILE` suffix: the image's setup
     script reads the file and writes the value into `app.ini` (an `emptyDir`) on every start.
   - Without the Secret the pod stays in `CreateContainerConfigError`.

3. Write the site values (table above), outside the repository checkout:

   ```sh
   cp deploy/gitea/helm/values-production.example.yaml ~/gitea-site.yaml
   ```

4. Review the rendered manifests, then install and wait:

   ```sh
   helm template gitea deploy/gitea/helm/gitea -n gitea -f ~/gitea-site.yaml | less
   helm upgrade --install gitea deploy/gitea/helm/gitea -n gitea -f ~/gitea-site.yaml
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

The generated password is printed once. Log in at `server.rootUrl`, change it, then enable 2FA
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

- Clients connect to the `gitea-ssh` Service (`service.ssh.type` `LoadBalancer` or `NodePort`) on
  `service.ssh.port` (or `service.ssh.nodePort`); Gitea's built-in SSH server listens on 2222 in the pod and runs
  as non-root. Clone URLs in the UI use `SSH_DOMAIN` (`server.sshDomain`) and `SSH_PORT`, which the chart derives
  from the Service, so point DNS for the SSH host at the LoadBalancer address (`kubectl -n gitea get svc gitea-ssh`).
- Host keys are generated on first start under `/var/lib/gitea/data/ssh` on the PVC, so they survive restarts and
  are part of the backup.
- An Ingress cannot carry SSH. Without a LoadBalancer or reachable node ports, clone and push over HTTPS through the
  Ingress instead.
- `service.ssh.loadBalancerSourceRanges` is enforced by most cloud LoadBalancers; check yours (some need
  `service.ssh.externalTrafficPolicy: Local` to see client addresses, MetalLB ignores the field), otherwise
  firewall the port.

## Runner network reachability

- Runners are bare hosts outside the cluster. They reach Gitea at `server.rootUrl` through the Ingress, and over SSH
  through the `gitea-ssh` Service. Limit SSH to runner hosts and admins with
  `service.ssh.loadBalancerSourceRanges`, and the Ingress too if the instance is not meant to be public (e.g.
  ingress-nginx `nginx.ingress.kubernetes.io/whitelist-source-range` in `ingress.annotations`).
- Check from each runner host: `curl -fsS https://git.example.com/api/healthz`.
- Sandboxes never reach Gitea; clone and push happen on the host, as with compose
  ([`../README.md#runner-network-reachability`](../README.md#runner-network-reachability)).

## Persistence and backups

The PVC `gitea-data` holds repos, the SQLite DB, LFS objects and SSH host keys. The Secret `gitea-secrets` holds
`secret_key`, without which the DB cannot decrypt 2FA secrets and stored credentials: back both up together and
treat backups as secrets (a mode 0700 directory outside the repository checkout, files at 0600). `app.ini` is not
backed up; it is rebuilt from the chart's settings on every start.

The helper pod `gitea-volume-shell` mounts the volume for tar. It is rendered from the chart but never part of the
release:

- Never set `volumeShell.enabled` in `helm upgrade`: the pod would run next to Gitea on the ReadWriteOnce volume,
  which can be mounted by several pods on the same node.
- Do not run `helm upgrade` while scaled to 0: it sets `replicas` back to 1 and starts Gitea next to the helper pod.

Cold backup (consistent for SQLite):

```sh
backup="$HOME/backups/gitea/$(date +%F)"
install -d -m 0700 "$backup"
kubectl -n gitea scale deploy/gitea --replicas=0
kubectl -n gitea wait --for=delete pod -l app.kubernetes.io/name=gitea,app.kubernetes.io/instance=gitea --timeout=5m
helm template gitea deploy/gitea/helm/gitea -n gitea -f ~/gitea-site.yaml \
  --show-only templates/volume-shell.yaml --set volumeShell.enabled=true | kubectl -n gitea apply -f -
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
kubectl -n gitea wait --for=delete pod -l app.kubernetes.io/name=gitea,app.kubernetes.io/instance=gitea --timeout=5m
kubectl -n gitea delete secret gitea-secrets --ignore-not-found
kubectl -n gitea create secret generic gitea-secrets \
  --from-file=secret_key="$backup/secret_key" --from-file=internal_token="$backup/internal_token" \
  --from-file=jwt_secret="$backup/jwt_secret" --from-file=lfs_jwt_secret="$backup/lfs_jwt_secret"
helm template gitea deploy/gitea/helm/gitea -n gitea -f ~/gitea-site.yaml \
  --show-only templates/volume-shell.yaml --set volumeShell.enabled=true | kubectl -n gitea apply -f -
kubectl -n gitea wait --for=condition=Ready pod/gitea-volume-shell --timeout=5m
kubectl -n gitea exec gitea-volume-shell -- find /var/lib/gitea -mindepth 1 -delete
kubectl -n gitea exec -i gitea-volume-shell -- tar xzpf - -C /var/lib/gitea < "$backup/gitea-data.tgz"
kubectl -n gitea delete pod gitea-volume-shell --wait
kubectl -n gitea scale deploy/gitea --replicas=1
```

On a new cluster, install first ("Install"; the Secret from the backup instead of generated values), then restore.
Start it with the **same or a newer** image tag than the backup was taken with.

## Upgrades

1. Read the release notes of every version between the pinned and the target tag for breaking changes
   (https://github.com/go-gitea/gitea/releases).
2. Take a cold backup (above).
3. Bump the tag (keep the `-rootless` suffix): per site with `image.tag` in the site values, or the default in
   `gitea/values.yaml` together with `appVersion` in `gitea/Chart.yaml` and `../compose.yml`. Then:

   ```sh
   helm upgrade gitea deploy/gitea/helm/gitea -n gitea -f ~/gitea-site.yaml
   kubectl -n gitea rollout status deploy/gitea --timeout=15m
   kubectl -n gitea logs -f deploy/gitea
   ```

   DB migrations run before the server answers; the startup probe allows about 10 minutes.

Gitea cannot downgrade. `helm rollback` alone only restores the old image against the already migrated DB; to roll
back, restore the backup and start it with the old tag.

## Uninstall

`helm uninstall gitea -n gitea` removes the Deployment, Services, Ingress and ConfigMap. It keeps the PVC
`gitea-data` (`helm.sh/resource-policy: keep`), the Secret `gitea-secrets` and the namespace, so a later install
under the same release name and namespace picks up the same data. To wipe the instance, delete them by hand:

```sh
kubectl -n gitea delete pvc gitea-data
kubectl -n gitea delete secret gitea-secrets
```

## Migrating from the Kustomize manifests (#55)

The Kustomize manifests (`deploy/gitea/kubernetes/`) were replaced by this chart. An instance installed with them
moves over while keeping its volume and Secret:

1. Write the site values file first; the backup in step 3 renders its helper pod from it. Copy
   `values-production.example.yaml` to `~/gitea-site.yaml` (outside the repository checkout) and move every overlay
   setting into it:

   |Overlay|Site values|
   |---|---|
   |`gitea.env`: `GITEA__server__DOMAIN`, `ROOT_URL`, `SSH_DOMAIN`|`server.domain`, `server.rootUrl`, `server.sshDomain`|
   |`gitea.env`: `GITEA__server__SSH_PORT`|nothing: derived from `service.ssh.port` or `service.ssh.nodePort`|
   |`gitea.env`: any other `GITEA__*` entry|`extraSettings` (the render rejects keys the chart manages)|
   |`kustomization.yaml`: `images:` `newTag`|`image.tag`|
   |`service-ssh-patch.yaml`|`service.ssh.*`|
   |`ingress-patch.yaml`|`ingress.*`|
   |`pvc-patch.yaml`|`persistence.*`|
   |any other patch, e.g. a resources patch|`resources`, or the matching value in `gitea/values.yaml`|

   - Set `image.tag` to the tag the instance runs now (`kubectl -n gitea get deploy/gitea
     -o jsonpath='{.spec.template.spec.containers[0].image}'`), or a newer one after reading "Upgrades". The chart
     default may be older, and Gitea cannot run on a DB a newer version has already migrated.
   - Set `persistence.size` to at least the claim's current size, and `persistence.storageClass` to `""` or the
     claim's current class (`kubectl -n gitea get pvc gitea-data`): a claim cannot shrink or change class.

   Check that it renders while Gitea still runs, and that `image:` and every `GITEA__*` value match the running
   Deployment and its `gitea-env-*` ConfigMap:

   ```sh
   helm template gitea deploy/gitea/helm/gitea -n gitea -f ~/gitea-site.yaml | less
   kubectl -n gitea get deploy/gitea -o yaml | less
   kubectl -n gitea get configmap -o yaml | less
   ```

2. **Never run `kubectl delete -k`** on the old overlay: it deletes the PVC (and the namespace, with the Secret).
3. Take a cold backup with the commands in "Persistence and backups" (the chart's helper pod works on the old
   claim, since names match). The old pods have no `app.kubernetes.io/instance` label, so wait for them with
   `-l app.kubernetes.io/name=gitea` instead.
4. Delete the old Deployment, Services, Ingress and settings ConfigMaps. The Deployment's selector is immutable and
   differs from the chart's, so it cannot be taken over:

   ```sh
   kubectl -n gitea delete deploy/gitea svc/gitea-http svc/gitea-ssh ingress/gitea
   kubectl -n gitea get configmap -o name | grep '^configmap/gitea-env-' | xargs -r kubectl -n gitea delete
   ```

   A recreated SSH LoadBalancer may get a new address; update DNS for the SSH host, or pin the address through
   `service.ssh.annotations` if your LoadBalancer implementation supports it.
5. Let the release adopt the PVC `gitea-data`:

   ```sh
   kubectl -n gitea label pvc gitea-data app.kubernetes.io/managed-by=Helm
   kubectl -n gitea annotate pvc gitea-data meta.helm.sh/release-name=gitea meta.helm.sh/release-namespace=gitea
   ```

6. Keep `gitea-secrets` and the namespace as they are, then install with `~/gitea-site.yaml` as in "Install",
   step 4.

## Workflows

Publishing outputs and working on repos without upstream write access work exactly as described in
[`../README.md#workflows`](../README.md#workflows); only the Gitea URL differs.
