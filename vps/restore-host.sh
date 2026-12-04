#!/usr/bin/env bash
#
# Restore a bare-metal backup made by vps/backup-host.sh.
#
#   sudo bash vps/restore-host.sh /var/backups/ai-gateway/ai-gateway-host-....tar.gz
#
# The current data directory is moved aside before extraction and restored if
# the archive cannot be applied.

set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Run as root: sudo bash vps/restore-host.sh <backup.tar.gz>" >&2
  exit 1
fi

FILE="${1:-}"
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "Usage: sudo bash vps/restore-host.sh <backup.tar.gz>" >&2
  exit 1
fi
FILE="$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")"

SERVICE="${SERVICE:-ai-gateway}"
SERVICE_USER="${SERVICE_USER:-aigw}"
DATA_DIR="${DATA_DIR:-/var/lib/ai-gateway}"
ENV_FILE="${ENV_FILE:-/etc/ai-gateway.env}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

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

if ! command -v systemctl >/dev/null 2>&1; then
  echo "systemctl is required." >&2
  exit 1
fi

echo "This will REPLACE:"
echo "  $DATA_DIR"
echo "  $ENV_FILE"
echo "with the contents of:"
echo "  $FILE"
read -r -p "Type RESTORE to continue: " answer
if [ "$answer" != "RESTORE" ]; then
  echo "Cancelled."
  exit 1
fi

DATA_REL="${DATA_DIR#/}"
ENV_REL="${ENV_FILE#/}"
echo "==> Validating archive"
if ! tar -tzf "$FILE" >/dev/null 2>&1; then
  echo "Not a readable .tar.gz archive: $FILE" >&2
  exit 1
fi
if ! tar -tzf "$FILE" | awk -v data="$DATA_REL" -v env="$ENV_REL" '
  BEGIN { bad = 0; n = 0 }
  {
    n++
    p = $0
    sub(/^\.\//, "", p)
    if (p ~ /^\// || p ~ /(^|\/)\.\.(\/|$)/) bad = 1
    else if (p != env && p != data && index(p, data "/") != 1) bad = 1
  }
  END { exit (bad || n == 0) }
'; then
  echo "Refusing archive: empty, unsafe paths, or contents outside $DATA_DIR and $ENV_FILE." >&2
  exit 1
fi

WAS_ACTIVE=0
if systemctl is-active --quiet "$SERVICE"; then
  WAS_ACTIVE=1
fi

echo "==> Stopping $SERVICE"
systemctl stop "$SERVICE" 2>/dev/null || true

OLD_DATA=""
OLD_ENV=""
RESTORED=0
cleanup() {
  local status=$?
  trap - EXIT

  if [ "$RESTORED" -eq 1 ]; then
    [ -n "$OLD_DATA" ] && rm -rf "$OLD_DATA"
    [ -n "$OLD_ENV" ] && rm -f "$OLD_ENV"
  else
    echo "Restore failed; rolling back." >&2
    if [ -n "$OLD_DATA" ] && [ -d "$OLD_DATA" ]; then
      rm -rf "$DATA_DIR"
      mv "$OLD_DATA" "$DATA_DIR"
    elif [ -z "$OLD_DATA" ]; then
      rm -rf "$DATA_DIR"
    fi
    if [ -n "$OLD_ENV" ] && [ -f "$OLD_ENV" ]; then
      cp -p "$OLD_ENV" "$ENV_FILE"
    fi
  fi

  if [ "$WAS_ACTIVE" -eq 1 ]; then
    echo "==> Starting $SERVICE again"
    systemctl start "$SERVICE" || true
  fi
  exit "$status"
}
trap cleanup EXIT

if [ -d "$DATA_DIR" ]; then
  OLD_DATA="$DATA_DIR.pre-restore-$STAMP"
  mv "$DATA_DIR" "$OLD_DATA"
fi
if [ -f "$ENV_FILE" ]; then
  OLD_ENV="$ENV_FILE.pre-restore-$STAMP"
  cp -p "$ENV_FILE" "$OLD_ENV"
fi

echo "==> Extracting"
tar -xzf "$FILE" -C /

if [ ! -d "$DATA_DIR" ]; then
  echo "Archive did not contain $DATA_DIR" >&2
  exit 1
fi

if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
fi
chmod 700 "$DATA_DIR"
if [ -f "$ENV_FILE" ]; then
  chown root:root "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

RESTORED=1
echo "Restore complete."
