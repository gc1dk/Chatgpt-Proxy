#!/usr/bin/env bash
#
# Back up the Docker stack's /data volume (profile, chats, settings, usage).
# Stops the gateway briefly so Chromium is not writing during the archive.
#
#   bash vps/backup.sh
#
# Restore with vps/restore.sh.

set -euo pipefail
umask 077
cd "$(dirname "$0")"

BACKUP_DIR="${BACKUP_DIR:-$PWD/backups}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="ai-gateway-$STAMP.tar.gz"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required." >&2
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

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

restart() {
  echo "==> Starting gateway again"
  docker compose start gateway >/dev/null || true
}
trap restart EXIT

echo "==> Stopping gateway for a consistent snapshot"
docker compose stop gateway >/dev/null

echo "==> Archiving volume $VOL"
docker run --rm \
  -v "$VOL:/data:ro" \
  -v "$BACKUP_DIR:/backup" \
  alpine:3.20 tar -C /data -czf "/backup/$FILE" .

# The tar container runs as root, so the archive is root-owned on the host.
# Hand it back to the invoking user before tightening permissions.
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"
docker run --rm -v "$BACKUP_DIR:/backup" alpine:3.20 \
  chown "$HOST_UID:$HOST_GID" "/backup/$FILE" 2>/dev/null || true
chmod 600 "$BACKUP_DIR/$FILE" 2>/dev/null || \
  echo "Warning: could not chmod 600 $BACKUP_DIR/$FILE; check its owner." >&2

# Keep two weeks of daily snapshots.
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'ai-gateway-*.tar.gz' -mtime +14 -delete

echo "Backup written: $BACKUP_DIR/$FILE"
du -h "$BACKUP_DIR/$FILE"
echo
echo "Note: vps/.env is not in this archive. Back it up separately."
