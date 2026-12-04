#!/usr/bin/env bash
#
# Rebuild the Docker image from the current checkout and roll it out.
#
#   bash vps/update.sh
#
# The named /data volume (login profile, chats, usage) is preserved.

set -euo pipefail
cd "$(dirname "$0")"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required." >&2
  exit 1
fi

echo "==> Pulling the current Caddy image"
docker compose pull caddy

echo "==> Building gateway image"
docker compose build --pull gateway

echo "==> Recreating containers"
docker compose up -d --remove-orphans

echo "==> Status"
docker compose ps
echo
echo "Follow logs with: docker compose logs -f gateway"
