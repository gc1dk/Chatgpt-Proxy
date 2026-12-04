#!/usr/bin/env bash
#
# Restore a Docker stack backup created by vps/backup.sh.
#
#   bash vps/restore.sh vps/backups/ai-gateway-20260101T000000Z.tar.gz
#
# Replaces the entire /data volume. The gateway is stopped during restore.
# A pre-restore snapshot is written next to the archive before anything is
# deleted, and is used automatically if extraction fails.

set -euo pipefail
cd "$(dirname "$0")"

FILE="${1:-}"
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "Usage: bash vps/restore.sh <backup.tar.gz>" >&2
  exit 1
fi
FILE="$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")"
FILE_DIR="$(dirname "$FILE")"
FILE_NAME="$(basename "$FILE")"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required." >&2
  exit 1
fi
if ! command -v tar >/dev/null 2>&1; then
  echo "tar is required to validate the archive." >&2
  exit 1
fi

CID="$(docker compose ps -aq gateway || true)"
if [ -z "$CID" ]; then
  echo "The gateway container does not exist yet. Start the stack first." >&2
  exit 1
fi

VOL="$(docker inspect "$CID" --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}')"
if [ -z "$VOL" ]; then
  echo "Could not find the named /data volume on the gateway container." >&2
  exit 1
fi

echo "==> Validating archive"
if ! tar -tzf "$FILE" >/dev/null 2>&1; then
  echo "Not a readable .tar.gz archive: $FILE" >&2
  exit 1
fi
if ! tar -tzf "$FILE" | awk '
  BEGIN { bad = 0; n = 0 }
  { n++; if ($0 ~ /^\// || $0 ~ /(^|\/)\.\.(\/|$)/) bad = 1 }
  END { exit (bad || n == 0) }
'; then
  echo "Refusing an empty archive or one with absolute/parent-traversal paths." >&2
  exit 1
fi

echo "This will REPLACE all data in volume '$VOL' with:"
echo "  $FILE"
read -r -p "Type RESTORE to continue: " answer
if [ "$answer" != "RESTORE" ]; then
  echo "Cancelled."
  exit 1
fi

restart() {
  echo "==> Starting gateway again"
  docker compose start gateway >/dev/null || true
}
trap restart EXIT

echo "==> Stopping gateway"
docker compose stop gateway >/dev/null

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SAFETY_NAME="pre-restore-$STAMP.tar.gz"
SAFETY="$FILE_DIR/$SAFETY_NAME"

echo "==> Snapshotting current volume to $SAFETY"
if ! docker run --rm --user 0:0 \
  -v "$VOL:/data:ro" \
  -v "$FILE_DIR:/backup" \
  ai-gateway:local tar -C /data -czf "/backup/$SAFETY_NAME" .; then
  echo "Snapshot failed; current volume was not modified." >&2
  exit 1
fi
docker run --rm --user 0:0 -v "$FILE_DIR:/backup" ai-gateway:local \
  chown "$(id -u):$(id -g)" "/backup/$SAFETY_NAME" 2>/dev/null || true
chmod 600 "$SAFETY" 2>/dev/null || true

restore_volume() {
  docker run --rm --user 0:0 \
    -v "$VOL:/data" \
    -v "$FILE_DIR:/backup:ro" \
    ai-gateway:local sh -c '
      set -eu
      find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +
      tar -xzf "/backup/$1" -C /data
      chown -R node:node /data
    ' sh "$1"
}

echo "==> Restoring volume"
if ! restore_volume "$FILE_NAME"; then
  echo "Restore failed; rolling back from $SAFETY" >&2
  if ! restore_volume "$SAFETY_NAME"; then
    echo "Rollback failed too. The previous data is in: $SAFETY" >&2
  fi
  exit 1
fi

echo "Restore complete."
echo "Pre-restore snapshot: $SAFETY"
