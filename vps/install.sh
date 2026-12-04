#!/usr/bin/env bash
#
# AI Gateway — bare-metal VPS installer for Debian/Ubuntu + systemd.
#
#   sudo bash vps/install.sh
#
# Installs Node.js 22 when needed, Chromium + its Linux libraries, the aigw
# service user, /opt/ai-gateway, /etc/ai-gateway.env, and a systemd unit.
# Idempotent: safe to run again to update the app files and restart.
#
# It does NOT install a TLS proxy. See vps/README.md for Caddy/nginx.

set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Run this installer as root: sudo bash vps/install.sh" >&2
  exit 1
fi

APP_DIR="${APP_DIR:-/opt/ai-gateway}"
DATA_DIR="${DATA_DIR:-/var/lib/ai-gateway}"
ENV_FILE="${ENV_FILE:-/etc/ai-gateway.env}"
SERVICE_FILE="/etc/systemd/system/ai-gateway.service"
SERVICE_USER="${SERVICE_USER:-aigw}"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "$SERVICE_USER" in
  root|"")
    echo "Refusing SERVICE_USER='$SERVICE_USER'. Use a dedicated non-root account." >&2
    exit 1
    ;;
esac
if [[ ! "$SERVICE_USER" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
  echo "Refusing SERVICE_USER='$SERVICE_USER'. Use lowercase letters, digits, '_' or '-'." >&2
  exit 1
fi

for path in "$APP_DIR" "$DATA_DIR" "$ENV_FILE"; do
  case "$path" in
    /*) ;;
    *)
      echo "Refusing relative path: '$path'. Use absolute APP_DIR/DATA_DIR/ENV_FILE paths." >&2
      exit 1
      ;;
  esac
  case "$path" in
    /|""|/etc|/var|/opt|/usr|/home)
      echo "Refusing unsafe path: '$path'. Use dedicated APP_DIR/DATA_DIR/ENV_FILE paths." >&2
      exit 1
      ;;
  esac
  case "$path" in
    *[!A-Za-z0-9._/-]*)
      echo "Refusing path with unsupported characters: '$path'. Use letters, digits, '.', '_', '-' and '/'." >&2
      exit 1
      ;;
  esac
done

if [ ! -f "$SRC_DIR/server.js" ]; then
  echo "server.js not found next to vps/. Run this from a full project checkout." >&2
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1 || ! command -v systemctl >/dev/null 2>&1; then
  echo "This installer targets Debian/Ubuntu with systemd." >&2
  echo "Use the Docker option in vps/README.md on other distributions." >&2
  exit 1
fi

echo "==> Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl gnupg tar

echo "==> Checking Node.js"
need_node=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  if [ "$major" -ge 18 ] 2>/dev/null; then need_node=0; fi
  # A Node under /root or /home is invisible to the service user (ProtectHome).
  case "$(command -v node)" in
    /root/*|/home/*) need_node=1 ;;
  esac
fi
if [ "$need_node" -eq 1 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
# Prefer the system Node installed above. This also ignores an nvm Node under
# /root that the service user could never execute.
if [ "$need_node" -eq 1 ] && [ -x /usr/bin/node ]; then
  NODE_BIN=/usr/bin/node
else
  hash -r
  NODE_BIN="$(command -v node)"
fi
case "$NODE_BIN" in
  /root/*|/home/*)
    echo "Node is installed under $NODE_BIN, which the hardened service cannot read." >&2
    echo "Install a system-wide Node 22 from https://nodejs.org/ or NodeSource and retry." >&2
    exit 1
    ;;
esac
NPM_BIN="$(dirname "$NODE_BIN")/npm"
[ -x "$NPM_BIN" ] || NPM_BIN="$(command -v npm)"
echo "Node: $("$NODE_BIN" --version) ($NODE_BIN)  npm: $("$NPM_BIN" --version)"

echo "==> Creating service user and directories"
if ! getent group "$SERVICE_USER" >/dev/null 2>&1; then
  groupadd --system "$SERVICE_USER"
fi
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --gid "$SERVICE_USER" --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
fi
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0700 "$APP_DIR" "$DATA_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0700 "$DATA_DIR/profile" "$DATA_DIR/.cache"

echo "==> Copying application files"
systemctl stop ai-gateway 2>/dev/null || true
tar -C "$SRC_DIR" \
  --exclude=node_modules \
  --exclude=profile \
  --exclude=.env \
  --exclude=vps/.env \
  --exclude=.git \
  --exclude=chats.json \
  --exclude=settings.json \
  --exclude=usage.json \
  --exclude=test \
  --exclude=vps/backups \
  --exclude=.playwright \
  --exclude='*.log' \
  -cf - . | tar -C "$APP_DIR" -xf -

echo "==> Installing dependencies"
cd "$APP_DIR"
"$NPM_BIN" ci --omit=dev --no-audit --no-fund

echo "==> Installing Playwright Chromium and system libraries"
export PLAYWRIGHT_BROWSERS_PATH="$APP_DIR/.playwright"
"$NODE_BIN" "$APP_DIR/node_modules/playwright/cli.js" install --with-deps chromium

echo "==> Setting ownership"
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR" "$DATA_DIR"

echo "==> Writing environment file"
if [ ! -f "$ENV_FILE" ]; then
  token="$("$NODE_BIN" -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
  sed \
    -e "s|^AUTH_TOKEN=.*|AUTH_TOKEN=$token|" \
    -e "s|^PROFILE=.*|PROFILE=$DATA_DIR/profile|" \
    -e "s|^CHATS_FILE=.*|CHATS_FILE=$DATA_DIR/chats.json|" \
    -e "s|^SETTINGS_FILE=.*|SETTINGS_FILE=$DATA_DIR/settings.json|" \
    -e "s|^USAGE_FILE=.*|USAGE_FILE=$DATA_DIR/usage.json|" \
    "$SRC_DIR/vps/ai-gateway.env.example" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "Generated $ENV_FILE with a random AUTH_TOKEN."
else
  echo "Keeping existing $ENV_FILE."
fi

echo "==> Installing systemd unit"
install -m 0644 "$SRC_DIR/vps/ai-gateway.service" "$SERVICE_FILE"
# The unit file documents the default layout. Render the paths and Node binary
# actually used by this installation so custom APP_DIR/DATA_DIR overrides work
# and a system Node outside /usr/bin is not silently ignored by systemd.
sed -i \
  -e "s|^User=.*|User=$SERVICE_USER|" \
  -e "s|^Group=.*|Group=$SERVICE_USER|" \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=$APP_DIR|" \
  -e "s|^EnvironmentFile=.*|EnvironmentFile=$ENV_FILE|" \
  -e "s|^Environment=HOME=.*|Environment=HOME=$DATA_DIR|" \
  -e "s|^Environment=XDG_CACHE_HOME=.*|Environment=XDG_CACHE_HOME=$DATA_DIR/.cache|" \
  -e "s|^Environment=PLAYWRIGHT_BROWSERS_PATH=.*|Environment=PLAYWRIGHT_BROWSERS_PATH=$APP_DIR/.playwright|" \
  -e "s|^ExecStart=.*|ExecStart=$NODE_BIN server.js|" \
  -e "s|^ReadWritePaths=.*|ReadWritePaths=$DATA_DIR|" \
  -e "s|^Documentation=.*|Documentation=file:$APP_DIR/vps/README.md|" \
  "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable ai-gateway
systemctl restart ai-gateway

LISTEN_PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)"
LISTEN_PORT="${LISTEN_PORT%\"}"
LISTEN_PORT="${LISTEN_PORT#\"}"
LISTEN_PORT="${LISTEN_PORT%\'}"
LISTEN_PORT="${LISTEN_PORT#\'}"
LISTEN_PORT="${LISTEN_PORT:-3000}"
echo "==> Waiting for the gateway on 127.0.0.1:$LISTEN_PORT"
ready=0
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:$LISTEN_PORT/health" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done

echo
if [ "$ready" -eq 1 ]; then
  echo "AI Gateway is healthy on http://127.0.0.1:$LISTEN_PORT"
else
  echo "The service is running but /health is not ready yet."
  echo "Inspect: journalctl -u ai-gateway -n 120 --no-pager"
fi
echo
echo "AUTH_TOKEN: grep '^AUTH_TOKEN=' $ENV_FILE"
echo "Logs:       journalctl -u ai-gateway -f"
echo
echo "Next: put Caddy or nginx in front and enable HTTPS."
echo "      See $APP_DIR/vps/README.md"
echo
systemctl --no-pager --lines=8 status ai-gateway || true
