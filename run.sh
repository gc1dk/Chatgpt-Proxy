#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install
fi

if [ ! -f .env ] && [ -f .env.example ]; then
  cp .env.example .env
  echo "Created .env from .env.example"
fi

echo "Starting AI Gateway... open http://localhost:${PORT:-3000}"
exec node server.js
