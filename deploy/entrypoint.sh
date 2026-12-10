#!/bin/sh
# Turns the container's environment into engine flags. Anything given on the container's command line is passed
# through, so `docker run etlo --dev` or an extra `--workspace` works without editing this file.
#
#   WORKSPACES        comma-separated `<id>=<path>` pairs, default `team=/workspaces/team`
#   ORIGINS           comma-separated origins browsers reach the engine at (`https://etlo.example.com`);
#                     every name that is not the one in the address bar must be here or sign-in is refused
#   HOST, PORT        bind address, default 0.0.0.0:4317 (the engine never terminates TLS; the proxy does)
#   DATA_DIR          holds secrets.key (created on first start, mode 600), secrets.json and auth.sqlite
#   TRUSTED_PROXIES   comma-separated addresses or ranges (`172.28.0.0/24`) whose X-Forwarded-For names the real
#                     client, so sign-in rate limits count per client rather than per proxy
#   INSECURE_COOKIES  `1` sends session cookies without the Secure attribute, for plain-http hosts on a tailnet
#                     or LAN; never behind a public address
#
# The secrets key itself never comes from the environment: the engine reads it from the file at $DATA_DIR.
set -eu

: "${HOST:=0.0.0.0}"
: "${PORT:=4317}"
: "${DATA_DIR:=/data}"
: "${WORKSPACES:=team=/workspaces/team}"
: "${ORIGINS:=}"
: "${TRUSTED_PROXIES:=}"
: "${INSECURE_COOKIES:=0}"

set -- --auth \
  --host "$HOST" \
  --port "$PORT" \
  --secrets-key-file "$DATA_DIR/secrets.key" \
  --ui /app/ui \
  --file-access uploads \
  "$@"

# Repeatable flags from the comma lists. Word splitting on IFS is the only array POSIX sh has.
IFS=,
for workspace in $WORKSPACES; do
  set -- "$@" --workspace "$workspace"
done
for origin in $ORIGINS; do
  set -- "$@" --origin "$origin"
done
for proxy in $TRUSTED_PROXIES; do
  set -- "$@" --trusted-proxy "$proxy"
done
unset IFS

if [ "$INSECURE_COOKIES" = 1 ]; then
  set -- "$@" --auth-insecure-cookies
fi

exec /app/engine/etlo-engine "$@"
