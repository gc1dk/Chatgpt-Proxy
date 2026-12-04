#!/usr/bin/env bash
#
# Validate vps/.env before starting the Docker stack.
#
#   bash vps/preflight.sh
#
# This is a guard against the two easiest public-deployment mistakes: leaving
# the example token/domain in place, or publishing plain HTTP by accident.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

ENV_FILE="${ENV_FILE:-.env}"
case "$ENV_FILE" in
  /*) ;;
  *) ENV_FILE="$PWD/$ENV_FILE" ;;
esac
fail=0
warn=0

say_ok() { echo "  OK    $*"; }
say_warn() { echo "  WARN  $*"; warn=$((warn + 1)); }
say_fail() { echo "  FAIL  $*"; fail=$((fail + 1)); }

get_env() {
  local key="$1"
  local value
  value="$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1)"
  value="${value%$'\r'}"
  if [[ "$value" == \"*\" && "$value" == *\" ]]; then value="${value:1:${#value}-2}"; fi
  if [[ "$value" == \'*\' && "$value" == *\' ]]; then value="${value:1:${#value}-2}"; fi
  printf '%s' "$value"
}

echo "AI Gateway VPS preflight"
echo "  env: $ENV_FILE"
echo

if [ ! -f "$ENV_FILE" ]; then
  say_fail "$ENV_FILE is missing. Copy .env.example to .env first."
  echo
  echo "Preflight failed."
  exit 1
fi

mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
if [ -n "$mode" ] && [ "$mode" != "600" ] && [ "$mode" != "400" ]; then
  say_warn "$ENV_FILE is mode $mode; use: chmod 600 $ENV_FILE"
else
  say_ok "$ENV_FILE permissions are restrictive"
fi

token="$(get_env AUTH_TOKEN)"
domain="$(get_env DOMAIN)"

if [ -z "$token" ]; then
  say_fail "AUTH_TOKEN is empty"
elif [[ "$token" == change-me* ]]; then
  say_fail "AUTH_TOKEN is still the example value"
elif [ "${#token}" -lt 24 ]; then
  say_fail "AUTH_TOKEN is shorter than 24 characters"
else
  say_ok "AUTH_TOKEN is set (${#token} characters)"
fi

if [ -z "$domain" ]; then
  say_fail "DOMAIN is empty"
elif [[ "$domain" == *://* ]]; then
  say_fail "DOMAIN must be a hostname (or :80), not a URL with a scheme"
elif [[ "$domain" == gateway.example.com ]]; then
  say_fail "DOMAIN is still the example value"
elif [ "$domain" = ":80" ]; then
  say_warn "DOMAIN=:80 serves plain HTTP; use only for a temporary test"
else
  say_ok "DOMAIN is $domain"
fi

if ! command -v docker >/dev/null 2>&1; then
  say_warn "docker is not installed; skipping Compose validation"
elif ! docker compose version >/dev/null 2>&1; then
  say_warn "docker compose v2 is not available; skipping Compose validation"
else
  if docker compose config -q >/dev/null 2>&1; then
    say_ok "docker compose config is valid"
  else
    say_fail "docker compose config failed; run: docker compose config"
  fi
fi

for file in Dockerfile docker-compose.yml Caddyfile; do
  if [ -f "$file" ]; then
    say_ok "$file is present"
  else
    say_fail "$file is missing"
  fi
done

echo
if [ "$fail" -ne 0 ]; then
  echo "Preflight failed: $fail error(s), $warn warning(s)."
  exit 1
fi

echo "Preflight passed: $warn warning(s)."
echo "Next: docker compose up -d --build"
