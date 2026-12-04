#!/usr/bin/env bash
#
# Remove a bare-metal systemd install.
#
#   sudo bash vps/uninstall.sh            # keep /var/lib/ai-gateway
#   sudo bash vps/uninstall.sh --purge    # also delete profile, chats, usage
#   sudo bash vps/uninstall.sh --yes      # no confirmation prompt
#
# Caddy/nginx configuration is intentionally left alone. Remove it yourself if
# this host exists only for the gateway.

set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Run as root: sudo bash vps/uninstall.sh [--purge] [--yes]" >&2
  exit 1
fi

APP_DIR="${APP_DIR:-/opt/ai-gateway}"
DATA_DIR="${DATA_DIR:-/var/lib/ai-gateway}"
ENV_FILE="${ENV_FILE:-/etc/ai-gateway.env}"
SERVICE_FILE="/etc/systemd/system/ai-gateway.service"
SERVICE_USER="${SERVICE_USER:-aigw}"
PURGE=0
ASSUME_YES=0

for path in "$APP_DIR" "$DATA_DIR" "$ENV_FILE"; do
  case "$path" in
    /|""|/etc|/var|/opt|/usr|/home)
      echo "Refusing unsafe path: '$path'. Override APP_DIR/DATA_DIR/ENV_FILE with a dedicated path." >&2
      exit 1
      ;;
  esac
done

for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help)
      echo "Usage: sudo bash vps/uninstall.sh [--purge] [--yes]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

echo "This will remove:"
echo "  $SERVICE_FILE"
echo "  $APP_DIR"
echo "  $ENV_FILE"
if [ "$PURGE" -eq 1 ]; then
  echo "  $DATA_DIR (profile, chats, usage)"
fi
if [ "$ASSUME_YES" -ne 1 ]; then
  read -r -p "Type REMOVE to continue: " answer
  if [ "$answer" != "REMOVE" ]; then
    echo "Cancelled."
    exit 1
  fi
fi

echo "==> Stopping and disabling the service"
systemctl stop ai-gateway 2>/dev/null || true
systemctl disable ai-gateway 2>/dev/null || true
rm -f "$SERVICE_FILE"
systemctl daemon-reload

echo "==> Removing application and environment file"
rm -rf "$APP_DIR"
rm -f "$ENV_FILE"

if [ "$PURGE" -eq 1 ]; then
  echo "==> Removing data"
  rm -rf "$DATA_DIR"
  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    userdel "$SERVICE_USER" 2>/dev/null || true
  fi
  if getent group "$SERVICE_USER" >/dev/null 2>&1; then
    groupdel "$SERVICE_USER" 2>/dev/null || true
  fi
  echo "Data and service user removed."
else
  echo "Kept $DATA_DIR. Re-run the installer to reuse the profile and chats."
fi

echo
echo "Done. Reverse-proxy configuration (Caddy/nginx) was left in place."
