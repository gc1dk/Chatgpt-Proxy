#!/bin/sh
# Start a virtual X display, an unauthenticated VNC server bound to the
# container interface (the Compose file publishes it on 127.0.0.1 only), and
# the normal gateway with a visible Chromium window.

set -eu

DISPLAY_NUM="${DISPLAY:-:99}"
VNC_PORT="${VNC_PORT:-5900}"

mkdir -p /tmp/.X11-unix

Xvfb "$DISPLAY_NUM" -screen 0 600x1000x24 -ac \
  >/tmp/ai-gateway-xvfb.log 2>&1 &
XVFB_PID=$!

x11vnc -display "$DISPLAY_NUM" -nopw -forever -shared -quiet \
  -rfbport "$VNC_PORT" >/tmp/ai-gateway-x11vnc.log 2>&1 &
VNC_PID=$!

APP_PID=""

cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  kill "$VNC_PID" "$XVFB_PID" 2>/dev/null || true
  [ -n "$APP_PID" ] && wait "$APP_PID" 2>/dev/null || true
  wait "$VNC_PID" "$XVFB_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

sleep 1
if ! kill -0 "$XVFB_PID" 2>/dev/null || ! kill -0 "$VNC_PID" 2>/dev/null; then
  echo "Xvfb or x11vnc failed. See /tmp/ai-gateway-xvfb.log and /tmp/ai-gateway-x11vnc.log" >&2
  tail -n 40 /tmp/ai-gateway-xvfb.log /tmp/ai-gateway-x11vnc.log 2>/dev/null || true
  exit 1
fi

cat <<EOF

============================================================
  Headed login is running.
============================================================

  1. On your computer, open an SSH tunnel:

       ssh -L ${VNC_PORT}:127.0.0.1:${VNC_PORT} USER@YOUR_VPS

  2. Connect a VNC viewer to 127.0.0.1:${VNC_PORT}

     The VNC server has no password, but it is published only on the
     VPS loopback interface. Keep the SSH tunnel private.

  3. Sign in / solve the challenge in the browser window.
  4. Press Ctrl+C here when finished.

  The profile is stored in the gateway-data volume at /data/profile.
  Start the normal gateway again afterwards:

       docker compose up -d gateway

============================================================

EOF

node server.js
