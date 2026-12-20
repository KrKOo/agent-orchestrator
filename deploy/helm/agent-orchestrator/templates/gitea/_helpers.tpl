{{/*
Optional shared Gitea (README.md, "Gitea (optional)"). Inlined rather than a subchart: it shares images.registry,
images.pullSecrets, podSecurity and the ingress.className fallback, and its namespace guard needs runners.namespace.
Object names are fixed (gitea, gitea-http, gitea-data, gitea-env): Gitea has its own namespace, and the fixed claim
name lets a release adopt the data volume of an older Gitea install (README.md, Gitea migration).
*/}}

{{- define "orch.giteaNamespace" -}}
{{- .Values.gitea.namespace | default (printf "%s-gitea" .Release.Namespace) -}}
{{- end -}}

{{/* Deployment and Service selector. The Deployment selector is immutable, so never change these. */}}
{{- define "orch.giteaSelectorLabels" -}}
app.kubernetes.io/name: gitea
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "orch.giteaLabels" -}}
{{ include "orch.giteaSelectorLabels" . }}
app.kubernetes.io/part-of: {{ .Chart.Name }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/*
Non-secret settings managed by the chart, as GITEA__<section>__<KEY>: "<value>". Injected as environment and turned
into app.ini by the image's setup script (environment-to-ini). Same keys and values as deploy/gitea/compose.yml,
except SSH, which the chart disables. Rendered into the ConfigMap, and parsed by orch.giteaValidate so extraSettings
cannot override any of them.
*/}}
{{- define "orch.giteaManagedEnv" -}}
GITEA__server__DOMAIN: {{ .Values.gitea.server.domain | quote }}
GITEA__server__ROOT_URL: {{ .Values.gitea.server.rootUrl | quote }}
GITEA__server__HTTP_PORT: "3000"
# HTTP only. Both keys are explicit because the rootless image's app.ini template turns the built-in SSH server on
# by default; DISABLE_SSH also hides SSH clone URLs in the UI.
GITEA__server__DISABLE_SSH: "true"
GITEA__server__START_SSH_SERVER: "false"
GITEA__server__LFS_START_SERVER: "true"
GITEA__database__DB_TYPE: "sqlite3"
# No web installer: otherwise the first visitor configures the instance and becomes admin.
GITEA__security__INSTALL_LOCK: "true"
GITEA__service__DISABLE_REGISTRATION: "true"
GITEA__service__SHOW_REGISTRATION_BUTTON: "false"
GITEA__service__REQUIRE_SIGNIN_VIEW: "true"
GITEA__openid__ENABLE_OPENID_SIGNIN: "false"
GITEA__openid__ENABLE_OPENID_SIGNUP: "false"
GITEA__repository__DEFAULT_PRIVATE: "private"
# Smaller attack surface: no CI runners, no outbound mail.
GITEA__actions__ENABLED: "false"
GITEA__mailer__ENABLED: "false"
# Keep it under /var/lib/gitea so it is on the data volume.
GITEA__lfs__PATH: "/var/lib/gitea/data/lfs"
{{- end -}}

{{/*
Render-time guards, included from the Gitea Deployment (so every render with gitea.enabled runs them, including
--show-only of the volume shell).
*/}}
{{- define "orch.giteaValidate" -}}
{{- $g := .Values.gitea -}}
{{- $ns := include "orch.giteaNamespace" . -}}
{{- /* Also with an empty runners.list: a later upgrade can add runners into that namespace. */ -}}
{{- if eq $ns (include "orch.runnersNamespace" .) -}}
{{- fail (printf "gitea.namespace %q must differ from the runners namespace: the runners' Role (secrets, pods/exec, delete) would reach Gitea's Secret, pod and data" $ns) -}}
{{- end -}}
{{- $tag := toString $g.image.tag -}}
{{- if or (empty $g.image.tag) (eq $tag "latest") -}}
{{- fail "gitea.image.tag must pin a version (e.g. 1.24.5-rootless), not be empty or latest: Gitea migrates the DB on start and cannot downgrade" -}}
{{- end -}}
{{- $domain := required "gitea.server.domain is required" $g.server.domain -}}
{{- $rootUrl := required "gitea.server.rootUrl is required" $g.server.rootUrl -}}
{{- if not (hasSuffix "/" $rootUrl) -}}
{{- fail (printf "gitea.server.rootUrl must end in /: %s" $rootUrl) -}}
{{- end -}}
{{- $rootHost := get (urlParse $rootUrl) "hostname" -}}
{{- if ne $rootHost $domain -}}
{{- fail (printf "gitea.server.rootUrl host %q must equal gitea.server.domain %q" $rootHost $domain) -}}
{{- end -}}
{{- /* Values of the standalone chart 0.1.0, copied from an old site file: refuse rather than ignore them. */ -}}
{{- $removed := list -}}
{{- if hasKey $g.service "ssh" -}}
{{- $removed = append $removed "gitea.service.ssh" -}}
{{- end -}}
{{- if hasKey $g.server "sshDomain" -}}
{{- $removed = append $removed "gitea.server.sshDomain" -}}
{{- end -}}
{{- if ne (default "ClusterIP" $g.service.http.type) "ClusterIP" -}}
{{- $removed = append $removed "gitea.service.http.type" -}}
{{- end -}}
{{- if $removed -}}
{{- fail (printf "%s: SSH is disabled and the Service is ClusterIP only; delete it from your values (README, Gitea migration)" (join ", " $removed)) -}}
{{- end -}}
{{- /* Secrets never come from values: the chart renders no Secret for Gitea, only references existingSecret. */ -}}
{{- range $k, $_ := $g.secrets -}}
{{- if ne $k "existingSecret" -}}
{{- fail (printf "gitea.secrets.%s: the only key is existingSecret; Gitea's secrets come from that Secret, created out of band (README, Gitea install)" $k) -}}
{{- end -}}
{{- end -}}
{{- if empty $g.secrets.existingSecret -}}
{{- fail "gitea.secrets.existingSecret must name the Secret created out of band (README, Gitea install); the chart never creates it" -}}
{{- end -}}
{{- /* Keys extraSettings must not set, upper-cased: the managed settings and the secrets (plain and _URI). */ -}}
{{- $reserved := list -}}
{{- range $k, $_ := include "orch.giteaManagedEnv" . | fromYaml -}}
{{- $reserved = append $reserved (upper $k) -}}
{{- end -}}
{{- range $k := list "GITEA__security__SECRET_KEY" "GITEA__security__INTERNAL_TOKEN" "GITEA__oauth2__JWT_SECRET" "GITEA__server__LFS_JWT_SECRET" -}}
{{- $reserved = concat $reserved (list (upper $k) (printf "%s_URI" (upper $k))) -}}
{{- end -}}
{{- range $k, $_ := $g.extraSettings -}}
{{- /* environment-to-ini also reads <KEY>__FILE, so compare without that suffix. */ -}}
{{- $key := upper $k | trimSuffix "__FILE" -}}
{{- if has $key $reserved -}}
{{- fail (printf "gitea.extraSettings.%s: the chart manages this setting (lockdown, ports, SSH, paths or secret wiring); it cannot be overridden" $k) -}}
{{- end -}}
{{- /* The setting name (after the last __) of a password, secret, token or key: it would land in the ConfigMap. */ -}}
{{- if regexMatch "(^|_)(PASSWD|PASSWORD|SECRET|TOKEN|KEY)(_URI)?$" (regexReplaceAll "^.*__" $key "") -}}
{{- fail (printf "gitea.extraSettings.%s looks like a secret; extraSettings land in a ConfigMap, so secrets cannot be set there" $k) -}}
{{- end -}}
{{- end -}}
{{- end -}}
