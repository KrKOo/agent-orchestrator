FROM alpine:3.20
# The squid uid/gid are pinned (31, Alpine's historical squid ids) and USER is numeric: kubernetes'
# runAsNonRoot cannot verify a named user, and the runner's kubernetes provider sets the same ids
# (EGRESS_UID/EGRESS_GID in packages/runner/src/sandbox/kubernetes.ts). The user exists before
# `apk add`, whose pre-install script keeps an existing squid user.
# Run squid as the unprivileged `squid` user from the start so it never drops
# privileges and can still open the inherited /dev/stdout for access_log.
RUN (getent group squid >/dev/null || addgroup -S -g 31 squid) \
 && (id squid >/dev/null 2>&1 || adduser -S -D -H -u 31 -G squid -h /var/cache/squid -s /sbin/nologin squid) \
 && apk add --no-cache squid \
 && test "$(id -u squid)" = 31 && test "$(id -g squid)" = 31 \
 && mkdir -p /var/cache/squid /var/log/squid \
 && touch /run/squid.pid \
 && chown -R squid:squid /var/cache/squid /var/log/squid /run/squid.pid
USER 31:31
CMD ["squid", "-N", "-f", "/etc/squid/orch.conf"]
