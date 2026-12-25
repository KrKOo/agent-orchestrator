{{/* Release-scoped base name, ≤ 63 characters. */}}
{{- define "orch.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* Selector labels; call with (dict "root" $ "component" "server|runner"). */}}
{{- define "orch.selectorLabels" -}}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/* Common labels; call with (dict "root" $ "component" "server|runner"). */}}
{{- define "orch.labels" -}}
{{ include "orch.selectorLabels" . }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end -}}

{{/* Label naming one runner of the release (never `orch.runner`: the runner reaps every pod carrying that). */}}
{{- define "orch.runnerNameLabel" -}}agent-orchestrator/runner{{- end -}}

{{/* <registry><repository>:<tag>; call with (dict "root" $ "image" .Values.images.x). */}}
{{- define "orch.image" -}}
{{- printf "%s%s:%s" .root.Values.images.registry .image.repository .image.tag -}}
{{- end -}}

{{/*
Runners never share the server's namespace: their Role (secrets, pods/exec, pod/service/policy delete) is
namespace-wide and would reach the server's Secret (GitHub credentials, session secret) and pod.
*/}}
{{- define "orch.runnersNamespace" -}}
{{- .Values.runners.namespace | default (printf "%s-runners" .Release.Namespace) -}}
{{- end -}}

{{/*
<fullname>-<suffix>, ≤ 63 characters (DNS label: Service names): the base is cut before the suffix is added, so the
suffix survives a long release name. Call with (dict "root" $ "suffix" "server").
*/}}
{{- define "orch.suffixedName" -}}
{{- $max := sub 63 (add1 (len .suffix)) | int -}}
{{- printf "%s-%s" (include "orch.fullname" .root | trunc $max | trimSuffix "-") .suffix -}}
{{- end -}}

{{- define "orch.serverName" -}}{{ include "orch.suffixedName" (dict "root" . "suffix" "server") }}{{- end -}}

{{- define "orch.serverSecretName" -}}
{{- .Values.server.existingSecret | default (include "orch.serverName" .) -}}
{{- end -}}

{{- define "orch.runnerServiceAccountName" -}}
{{- .Values.runners.serviceAccount.name | default (include "orch.suffixedName" (dict "root" . "suffix" "runner")) -}}
{{- end -}}

{{- define "orch.publicUrl" -}}
{{- if .Values.server.publicUrl -}}
{{- .Values.server.publicUrl -}}
{{- else if .Values.ingress.enabled -}}
{{- printf "%s://%s" (ternary "https" "http" (gt (len .Values.ingress.tls) 0)) .Values.ingress.host -}}
{{- else -}}
http://localhost:7800
{{- end -}}
{{- end -}}

{{/* The server's orch.server.json content (a dict, as YAML); `include` + `fromYaml` to use it. */}}
{{- define "orch.serverConfig" -}}
{{- $cfg := deepCopy .Values.server.config -}}
{{- $auth := $cfg.auth | default dict -}}
{{- $github := $cfg.github | default dict -}}
{{- $matrix := $cfg.matrix | default dict -}}
{{- $gitea := $cfg.gitea | default dict -}}
{{- if or (hasKey $auth "sessionSecret") (hasKey $auth "password") (hasKey $github "token") (hasKey $github "clientSecret") (hasKey $github "webhookSecret") (hasKey $matrix "accessToken") (hasKey $gitea "token") -}}
{{- fail "server.config must not hold secrets (sessionSecret, password, token, clientSecret, webhookSecret, matrix.accessToken, gitea.token): use server.secrets or server.existingSecret" -}}
{{- end -}}
{{- $_ := set $cfg "bind" "0.0.0.0:7800" -}}
{{- $_ := set $cfg "dataDir" "/data" -}}
{{- $_ := set $cfg "publicUrl" (include "orch.publicUrl" .) -}}
{{- if eq ($github.kind | default "") "app" -}}
{{- $_ := set $github "privateKeyPath" "/etc/orch/secrets/github-app.pem" -}}
{{- end -}}
{{- toYaml $cfg -}}
{{- end -}}

{{/* Removes null values from the given dict in place, at every level; prints nothing. */}}
{{- define "orch.dropNulls" -}}
{{- range $k, $v := deepCopy . -}}
{{- if kindIs "invalid" $v -}}
{{- $_ := unset $ $k -}}
{{- else if kindIs "map" $v -}}
{{- include "orch.dropNulls" (get $ $k) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
One runner entry with `runners.defaults` filled in, as YAML; call with (dict "root" $ "entry" $entry).
Top-level fields fall back by key (so `false`/`0` in an entry still win); config, storage and sandbox are deep-merged.
A null in sandbox.resources (say, a key whose lines are commented out) keeps the default instead of replacing it.
*/}}
{{- define "orch.runner" -}}
{{- $defaults := .root.Values.runners.defaults -}}
{{- $r := dict -}}
{{- range $k, $v := $defaults -}}
{{- $_ := set $r $k $v -}}
{{- end -}}
{{- range $k, $v := .entry -}}
{{- $_ := set $r $k $v -}}
{{- end -}}
{{- range $k := list "config" "storage" "sandbox" -}}
{{- $own := deepCopy (get $.entry $k | default dict) -}}
{{- if eq $k "sandbox" -}}
{{- $resources := pick $own "resources" -}}
{{- include "orch.dropNulls" $resources -}}
{{- $_ := unset $own "resources" -}}
{{- range $key, $value := $resources -}}
{{- $_ := set $own $key $value -}}
{{- end -}}
{{- end -}}
{{- $_ := set $r $k (mergeOverwrite (deepCopy (get $defaults $k | default dict)) $own) -}}
{{- end -}}
{{- toYaml $r -}}
{{- end -}}

{{/* Object names for one runner; call with (dict "root" $ "r" $resolvedRunner). */}}
{{- define "orch.runnerName" -}}{{ include "orch.fullname" .root }}-runner-{{ .r.name }}{{- end -}}
{{- define "orch.runnerClaim" -}}
{{- .r.storage.existingClaim | default (printf "%s-data" (include "orch.runnerName" .)) -}}
{{- end -}}
{{- define "orch.runnerTokenSecret" -}}
{{- .r.existingSecret | default (printf "%s-token" (include "orch.runnerName" .)) -}}
{{- end -}}

{{/* runner.json for one runner (a dict, as YAML); call with (dict "root" $ "r" $resolvedRunner). */}}
{{- define "orch.runnerConfig" -}}
{{- $root := .root -}}
{{- $r := .r -}}
{{- $cfg := deepCopy $r.config -}}
{{- $_ := unset $cfg "token" -}}
{{- $serverUrl := $r.serverUrl | default (printf "ws://%s.%s.svc:7800/runner/ws" (include "orch.serverName" $root) $root.Release.Namespace) -}}
{{- $pullSecrets := concat $root.Values.images.pullSecrets ($r.sandbox.imagePullSecrets | default list) | uniq -}}
{{- $k8s := dict "dataClaim" (include "orch.runnerClaim" .) "egressImage" (include "orch.image" (dict "root" $root "image" $root.Values.images.egress)) "sandboxImage" (include "orch.image" (dict "root" $root "image" $root.Values.images.sandbox)) "imagePullSecrets" $pullSecrets "nodeSelector" ($r.sandbox.nodeSelector | default dict) "tolerations" ($r.sandbox.tolerations | default list) -}}
{{- if $r.sandbox.runtimeClassName -}}
{{- $_ := set $k8s "runtimeClassName" $r.sandbox.runtimeClassName -}}
{{- end -}}
{{- /* Must equal the StatefulSet's pod labels (runner-statefulset.yaml): the egress policy selects the runner by them. */ -}}
{{- $podLabels := fromYaml (include "orch.selectorLabels" (dict "root" $root "component" "runner")) -}}
{{- $_ := set $podLabels (include "orch.runnerNameLabel" $root) $r.name -}}
{{- $_ := set $k8s "runnerPodLabels" $podLabels -}}
{{- $_ := set $cfg "serverUrl" $serverUrl -}}
{{- $_ := set $cfg "runnerId" (toString $r.id) -}}
{{- $_ := set $cfg "labels" ($r.labels | default list) -}}
{{- $_ := set $cfg "maxConcurrentJobs" $r.maxConcurrentJobs -}}
{{- $_ := set $cfg "maxManagers" $r.maxManagers -}}
{{- $_ := set $cfg "maxAssistants" $r.maxAssistants -}}
{{- $_ := set $cfg "acceptUntrusted" $r.acceptUntrusted -}}
{{- $_ := set $cfg "dataDir" "/data" -}}
{{- $_ := set $cfg "hostBind" "0.0.0.0" -}}
{{- $sandbox := dict "provider" "kubernetes" "kubernetes" $k8s -}}
{{- with $r.sandbox.resources -}}
{{- $_ := set $sandbox "resources" . -}}
{{- end -}}
{{- $_ := set $cfg "sandbox" $sandbox -}}
{{- toYaml $cfg -}}
{{- end -}}

{{/* Restricted-profile container securityContext. */}}
{{- define "orch.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities:
  drop: [ALL]
{{- end -}}

{{/* Restricted-profile pod securityContext; fsGroup makes a new (empty) claim writable for the uid. */}}
{{- define "orch.podSecurity" -}}
runAsNonRoot: true
runAsUser: {{ .Values.podSecurity.runAsUser }}
runAsGroup: {{ .Values.podSecurity.runAsGroup }}
fsGroup: {{ .Values.podSecurity.runAsGroup }}
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* Fails rendering on values the server or runners would reject at runtime, or that break isolation. */}}
{{- define "orch.validate" -}}
{{- $cfg := .Values.server.config -}}
{{- $auth := $cfg.auth | default dict -}}
{{- $github := $cfg.github | default dict -}}
{{- if and (eq ($auth.mode | default "none") "github") (ne ($github.kind | default "") "app") -}}
{{- fail "server.config.auth.mode \"github\" requires server.config.github.kind \"app\"" -}}
{{- end -}}
{{- if .Values.ingress.enabled -}}
{{- if not .Values.ingress.host -}}
{{- fail "ingress.enabled requires ingress.host" -}}
{{- end -}}
{{- if and (eq ($auth.mode | default "none") "none") (not .Values.ingress.allowUnauthenticated) -}}
{{- fail "ingress.enabled with server.config.auth.mode \"none\" exposes an unauthenticated server; set auth.mode \"github\" or ingress.allowUnauthenticated" -}}
{{- end -}}
{{- end -}}
{{- if and .Values.runners.list (eq (include "orch.runnersNamespace" .) .Release.Namespace) -}}
{{- fail "runners.namespace must differ from the release namespace: the runners' Role (secrets, pods/exec, delete) would reach the server's Secret and pod" -}}
{{- end -}}
{{- $names := dict -}}
{{- $ids := dict -}}
{{- range $i, $entry := .Values.runners.list -}}
{{- $r := fromYaml (include "orch.runner" (dict "root" $ "entry" $entry)) -}}
{{- $name := $r.name | default "" | toString -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?$" $name) -}}
{{- fail (printf "runners.list[%d].name %q must be a DNS label (lowercase alphanumerics and '-')" $i $name) -}}
{{- end -}}
{{- if gt (len (include "orch.runnerName" (dict "root" $ "r" $r))) 52 -}}
{{- fail (printf "runners.list[%d]: StatefulSet name %q is longer than 52 characters; shorten the name or the release" $i (include "orch.runnerName" (dict "root" $ "r" $r))) -}}
{{- end -}}
{{- $id := $r.id | default "" | toString -}}
{{- if or (gt (len $id) 63) (not (regexMatch "^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$" $id)) -}}
{{- fail (printf "runners.list[%d].id %q must be a kubernetes label value (≤ 63 characters, alphanumerics and -._ inside)" $i $id) -}}
{{- end -}}
{{- if hasKey $names $name -}}
{{- fail (printf "runners.list: duplicate name %q" $name) -}}
{{- end -}}
{{- if hasKey $ids $id -}}
{{- fail (printf "runners.list: duplicate id %q (two runners with one token replace each other's connection)" $id) -}}
{{- end -}}
{{- $_ := set $names $name true -}}
{{- $_ := set $ids $id true -}}
{{- if or (and $entry.token $entry.existingSecret) (and (not $entry.token) (not $entry.existingSecret)) -}}
{{- fail (printf "runners.list[%d] (%s) needs exactly one of token or existingSecret" $i $name) -}}
{{- end -}}
{{- if eq $r.storage.accessMode "ReadWriteOncePod" -}}
{{- fail (printf "runners.list[%d] (%s): storage.accessMode ReadWriteOncePod cannot work, sandbox pods mount the runner's claim; use ReadWriteOnce or ReadWriteMany" $i $name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
