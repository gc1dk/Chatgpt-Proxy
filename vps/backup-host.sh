#!/usr/bin/env bash
#
# Back up a bare-metal systemd install.
#
#   sudo bash vps/backup-host.sh
#
# Archives the browser profile, chats, usage and /etc/ai-gateway.env with a
# short service stop for a consistent profile snapshot. The archive contains
# secrets (cookies, token, chats) and is mode 0600.

set -euo pipefail
umask 077

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Run as root: sudo bash vps/backup-host.sh" >&2
  exit 1
fi

SERVICE="${SERVICE:-ai-gateway}"
DATA_DIR="${DATA_DIR:-/var/lib/ai-gateway}"
ENV_FILE="${ENV_FILE:-/etc/ai-gateway.env}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/ai-gateway}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$BACKUP_DIR/ai-gateway-host-$STAMP.tar.gz"

case "$DATA_DIR" in /*) ;; *) echo "DATA_DIR must be absolute." >&2; exit 1 ;; esac
case "$ENV_FILE" in /*) ;; *) echo "ENV_FILE must be absolute." >&2; exit 1 ;; esac
for path in "$DATA_DIR" "$ENV_FILE"; do
  case "$path" in
    /|/etc|/var|/opt|/usr|/home)
      echo "Refusing unsafe path: '$path'." >&2
      exit 1
      ;;
  esac
done

if [ ! -d "$DATA_DIR" ]; then
  echo "$DATA_DIR does not exist. Is this a systemd install?" >&2
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  echo "systemctl is required." >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

WAS_ACTIVE=0
if systemctl is-active --quiet "$SERVICE"; then
  WAS_ACTIVE=1
fi

restart() {
  if [ "$WAS_ACTIVE" -eq 1 ]; then
    echo "==> Starting $SERVICE again"
    systemctl start "$SERVICE" || true
  fi
}
trap restart EXIT

echo "==> Stopping $SERVICE for a consistent snapshot"
systemctl stop "$SERVICE" 2>/dev/null || true

DATA_REL="${DATA_DIR#/}"
ENV_REL="${ENV_FILE#/}"
FILES=("$DATA_REL")
if [ -f "$ENV_FILE" ]; then
  FILES+=("$ENV_REL")
fi

echo "==> Archiving data and environment"
tar -czf "$FILE" --exclude="${DATA_REL}/.cache" -C / "${FILES[@]}"
chmod 600 "$FILE"

# Keep two weeks of daily snapshots.
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'ai-gateway-host-*.tar.gz' -mtime +14 -delete

echo "Backup written: $FILE"
du -h "$FILE"
echo
echo "Copy it off the VPS. It contains the login profile, chats and AUTH_TOKEN."
echo "Restore with: sudo bash vps/restore-host.sh $FILE"
