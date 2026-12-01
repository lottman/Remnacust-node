#!/command/with-contenv sh

echo "[init-env] preparing runtime environment..."
umask 077

gen() {
    tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c "${1:-64}"
}

RNDSTR=$(gen 10)
INTERNAL_REST_TOKEN=$(gen 64)
XTLS_API_DIR="/run/remnacust-xray-${RNDSTR}"
mkdir -m 700 "$XTLS_API_DIR" || exit 1
INTERNAL_SOCKET_PATH="${XTLS_API_DIR}/internal.sock"
XTLS_API_SOCKET_PATH="${XTLS_API_DIR}/api.sock"

ENV_DIR=/run/s6/container_environment
mkdir -p "$ENV_DIR"

printf '%s' "$INTERNAL_REST_TOKEN"  > "$ENV_DIR/INTERNAL_REST_TOKEN"
printf '%s' "$INTERNAL_SOCKET_PATH" > "$ENV_DIR/INTERNAL_SOCKET_PATH"
printf '%s' "$XTLS_API_SOCKET_PATH" > "$ENV_DIR/XTLS_API_SOCKET_PATH"

node /etc/s6-overlay/scripts/core-bootstrap.cjs

node /etc/s6-overlay/scripts/core-boot.cjs
selection_status=$?
case "$selection_status" in 0|75) ;; *) exit "$selection_status" ;; esac
XRAY_CORE_VERSION=$(/usr/local/bin/rw-core version | head -n 1)
printf '%s' "$XRAY_CORE_VERSION" > "$ENV_DIR/XRAY_CORE_VERSION"
echo "[init-env] Xray version: $XRAY_CORE_VERSION"

echo "[init-env] done."
exit 0
