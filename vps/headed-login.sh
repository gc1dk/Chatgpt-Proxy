#!/usr/bin/env bash
#
# Interactive login helper for a headless bare-metal VPS.
#
# Runs the gateway with a virtual X display (Xvfb) and x11vnc, so you can
# complete a captcha, email code or 2FA in a real browser through an SSH
# tunnel. Press Ctrl+C when finished; the normal systemd service restarts.
#
#   sudo apt install -y xvfb x11vnc
#   sudo bash vps/headed-login.sh
#   ssh -L 5900:127.0.0.1:5900 you@your-vps
#   # connect a VNC client to 127.0.0.1:5900
#
# This script is for the systemd install. It is not used by the Docker stack.

set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Run as root: sudo bash vps/headed-login.sh" >&2
  exit 1
fi

if ! command -v Xvfb >/dev/null 2>&1 || ! command -v x11vnc >/dev/null 2>&1; then
  echo "Xvfb and x11vnc are required: sudo apt install -y xvfb x11vnc" >&2
  exit 1
fi

APP_DIR="${APP_DIR:-/opt/ai-gateway}"
DATA_DIR="${DATA_DIR:-/var/lib/ai-gateway}"
ENV_FILE="${ENV_FILE:-/etc/ai-gateway.env}"
SERVICE_USER="${SERVICE_USER:-aigw}"
DISPLAY_NUM="${DISPLAY_NUM:-:99}"
VNC_PORT="${VNC_PORT:-5900}"

if [ ! -f "$ENV_FILE" ]; then
  echo "$ENV_FILE not found. Run vps/install.sh first." >&2
  exit 1
fi

echo "==> Loading $ENV_FILE"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

# Keep the same state paths as the systemd service. These defaults matter when
# upgrading from an older environment file that does not list every path.
export PROFILE="${PROFILE:-$DATA_DIR/profile}"
export CHATS_FILE="${CHATS_FILE:-$DATA_DIR/chats.json}"
export SETTINGS_FILE="${SETTINGS_FILE:-$DATA_DIR/settings.json}"
export USAGE_FILE="${USAGE_FILE:-$DATA_DIR/usage.json}"
export HEADED=1
export DISPLAY="$DISPLAY_NUM"
export HOME="$DATA_DIR"
export XDG_CACHE_HOME="$DATA_DIR/.cache"
export PLAYWRIGHT_BROWSERS_PATH="$APP_DIR/.playwright"

# sudo resets the environment. Pass the app settings explicitly so the login
# browser writes to the same profile the headless service will use later.
APP_ENV_KEYS=(
  HOST PORT AUTH_TOKEN PROFILE CHATS_FILE SETTINGS_FILE USAGE_FILE
  CHAT_ENGINE_URL CHATGPT_EMAIL CHATGPT_PASSWORD
  NO_SANDBOX MAX_PAGES LOCALE USER_AGENT
  TIMEOUT RATE_LIMIT_RETRIES RATE_LIMIT_BASE_DELAY_MS MAX_PROMPT
  CONTEXT_BUDGET_TOKENS CONTEXT_TRIGGER CONTEXT_KEEP_RATIO COMPACT_INPUT_CHARS
  API_MAX_MESSAGES API_SESSION_TTL_MS API_SESSION_CAP
  CORS_ALLOW VERBOSE
)
APP_ENV_ARGS=()
for key in "${APP_ENV_KEYS[@]}"; do
  if [[ -v "$key" ]]; then
    APP_ENV_ARGS+=("$key=${!key}")
  fi
done

echo "==> Stopping the headless service"
systemctl stop ai-gateway 2>/dev/null || true

Xvfb "$DISPLAY_NUM" -screen 0 600x1000x24 -ac >/tmp/ai-gateway-xvfb.log 2>&1 &
XVFB_PID=$!
x11vnc -display "$DISPLAY_NUM" -localhost -nopw -forever -shared -quiet -rfbport "$VNC_PORT" \
  >/tmp/ai-gateway-x11vnc.log 2>&1 &
VNC_PID=$!

cleanup() {
  echo
  echo "==> Stopping the headed session"
  kill "$VNC_PID" "$XVFB_PID" 2>/dev/null || true
  wait "$VNC_PID" "$XVFB_PID" 2>/dev/null || true
  sleep 1
  echo "==> Restarting the headless service"
  systemctl start ai-gateway 2>/dev/null || true
}
trap cleanup EXIT INT TERM

sleep 1
if ! kill -0 "$XVFB_PID" 2>/dev/null || ! kill -0 "$VNC_PID" 2>/dev/null; then
  echo "Xvfb or x11vnc failed to start. See /tmp/ai-gateway-xvfb.log and /tmp/ai-gateway-x11vnc.log" >&2
  exit 1
fi

cat <<EOF

============================================================
Headed login is running.

1. On your computer, open an SSH tunnel:

   ssh -L ${VNC_PORT}:127.0.0.1:${VNC_PORT} ${SUDO_USER:-root}@YOUR_VPS_IP

2. Connect a VNC viewer to:

   127.0.0.1:${VNC_PORT}

3. Sign in / solve the challenge in the browser window.
4. Press Ctrl+C here when done.

The normal headless service restarts automatically.
The persistent profile is under $DATA_DIR/profile.
============================================================

EOF

sudo -u "$SERVICE_USER" \
  env DISPLAY="$DISPLAY_NUM" HEADED=1 HOME="$DATA_DIR" \
  XDG_CACHE_HOME="$DATA_DIR/.cache" \
  PLAYWRIGHT_BROWSERS_PATH="$APP_DIR/.playwright" \
  "${APP_ENV_ARGS[@]}" \
  node "$APP_DIR/server.js"
