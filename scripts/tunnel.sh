#!/usr/bin/env bash
set -euo pipefail

PORT="${1:-8000}"
if [ -n "${2:-}" ]; then
  ROOM="$2"
else
  CHARS="ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  ROOM=""
  for _ in 1 2 3 4; do
    ROOM+="${CHARS:RANDOM%${#CHARS}:1}"
  done
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

SERVER_PID=""
TUNNEL_PID=""
LOG="$(mktemp -t tunnel.XXXXXX)"

cleanup() {
  [ -n "$TUNNEL_PID" ] && kill "$TUNNEL_PID" 2>/dev/null || true
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null || true
  rm -f "$LOG"
}
trap cleanup EXIT INT TERM

if ! lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  (cd "$ROOT" && http-server -p "$PORT" -c-1 >/dev/null 2>&1) &
  SERVER_PID=$!
fi

URL=""
PROVIDER=""

# 1) Try Cloudflare quick tunnel first
if command -v cloudflared >/dev/null 2>&1; then
  cloudflared tunnel --url "http://localhost:$PORT" >"$LOG" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 40); do
    URL="$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$LOG" | head -n 1 || true)"
    [ -n "$URL" ] && { PROVIDER="cloudflared"; break; }
    kill -0 "$TUNNEL_PID" 2>/dev/null || break
    sleep 0.25
  done
  if [ -z "$URL" ]; then
    kill "$TUNNEL_PID" 2>/dev/null || true
    wait "$TUNNEL_PID" 2>/dev/null || true
    TUNNEL_PID=""
  fi
fi

# 2) Fallback to localhost.run over SSH (works when Cloudflare returns 429)
if [ -z "$URL" ]; then
  : >"$LOG"
  ssh -T -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ServerAliveInterval=30 -R "80:localhost:$PORT" nokey@localhost.run >"$LOG" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 60); do
    URL="$(grep -Eo 'https://[a-zA-Z0-9.-]+\.lhr\.life' "$LOG" | head -n 1 || true)"
    [ -n "$URL" ] && { PROVIDER="localhost.run"; break; }
    kill -0 "$TUNNEL_PID" 2>/dev/null || break
    sleep 0.25
  done
fi

if [ -z "$URL" ]; then
  echo "Could not start an HTTPS tunnel:" >&2
  cat "$LOG" >&2
  exit 1
fi

CONDUCTOR_URL="${URL}/app/conductor.html?room=${ROOM}"
PHONES_URL="${URL}/app/index.html?room=${ROOM}"
SIMULATOR_URL="http://localhost:${PORT}/app/index.html?room=${ROOM}"

if command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$SIMULATOR_URL" | pbcopy
  COPIED=" (copied to clipboard)"
else
  COPIED=""
fi

echo ""
echo "Tunnel:     ${PROVIDER} (port ${PORT})"
echo "Conductor:  ${CONDUCTOR_URL}"
echo "Phones:     ${PHONES_URL}"
echo "Simulator:  ${SIMULATOR_URL}${COPIED}"
echo ""
echo "Press Ctrl+C to stop."

wait "$TUNNEL_PID"
