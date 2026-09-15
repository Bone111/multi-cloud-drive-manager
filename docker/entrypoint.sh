#!/bin/sh
# CloudBridge container entrypoint (REQ-P0-11/P0-14): materialise /data, guard
# against a missing session key (refuse loudly rather than degrade to plaintext),
# then exec the Node server.
set -e

DATA_DIR="${CLOUDBRIDGE_DATA_DIR:-/data}"
mkdir -p "$DATA_DIR/logs" "$DATA_DIR/spool" "$DATA_DIR/xgj"

if [ -z "$CLOUDBRIDGE_SESSION_KEY" ]; then
  echo "FATAL: 缺少 CLOUDBRIDGE_SESSION_KEY（至少 32 字节），会话无法加密。"
  echo '      例：docker run -e CLOUDBRIDGE_SESSION_KEY="$(openssl rand -hex 32)" ...'
  exit 1
fi

if [ "$CHROMIUM_NO_SANDBOX" = "1" ]; then
  export CHROMIUM_EXECUTABLE_PATH="${CHROMIUM_EXECUTABLE_PATH:-}"
fi

echo "[cloudbridge] starting on port ${PORT:-8080}, data=${DATA_DIR}"
exec "$@"