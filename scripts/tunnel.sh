#!/usr/bin/env bash
set -euo pipefail

PORT="${1:-8000}"
if [ -n "${2:-}" ]; then
  ROOM="$(printf '%s' "$2" | tr '[:lower:]' '[:upper:]')"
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
  (cd "$ROOT" && http-server -p "$PORT" -c-1 --cors >/dev/null 2>&1) &
  SERVER_PID=$!
fi

URL=""
PROVIDER=""

# 1) Try Cloudflare quick tunnel first (HTTP/2 avoids QUIC blocks on campus Wi-Fi)
CF_ERR=""
if command -v cloudflared >/dev/null 2>&1; then
  cloudflared tunnel --protocol http2 --url "http://localhost:$PORT" >"$LOG" 2>&1 &
  TUNNEL_PID=$!
  for _ in $(seq 1 80); do
    URL="$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$LOG" | head -n 1 || true)"
    [ -n "$URL" ] && { PROVIDER="cloudflared"; break; }
    kill -0 "$TUNNEL_PID" 2>/dev/null || break
    sleep 0.25
  done
  if [ -z "$URL" ]; then
    CF_ERR="$(grep -E 'ERR|failed|429|error' "$LOG" | tail -n 2 || true)"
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

# Wait until the tunnel URL actually serves 200 OK before printing links
READY=0
if command -v curl >/dev/null 2>&1; then
  printf 'Waiting for %s tunnel to become reachable...' "$PROVIDER" >&2
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 3 "${URL}/app/conductor.html" >/dev/null 2>&1; then
      READY=1
      break
    fi
    kill -0 "$TUNNEL_PID" 2>/dev/null || break
    sleep 0.5
  done
  printf '\r\033[K' >&2
fi

SIMULATOR_URL="http://localhost:${PORT}/app/index.html?room=${ROOM}"
PHONES_URL="${URL}/app/index.html?room=${ROOM}"
CONDUCTOR_URL="${URL}/app/conductor.html?room=${ROOM}"

if command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$SIMULATOR_URL" | pbcopy
  COPIED=" (copied to clipboard)"
else
  COPIED=""
fi

echo ""
echo "Tunnel:     ${PROVIDER} (port ${PORT})$([ "$READY" -eq 1 ] && echo " — ready" || echo " — still propagating, wait a few seconds")"
echo "Simulator:  ${SIMULATOR_URL}${COPIED}"
echo "            -> Paste into Phase Study Simulator (25 local clients, zero tunnel traffic)"
echo "Phones:     ${PHONES_URL}"
echo "            -> Open on real phones (only these use the tunnel)"
echo "Conductor:  ${CONDUCTOR_URL}"
echo "            -> Open if you want a QR code for the phones"
if [ "$PROVIDER" = "localhost.run" ]; then
  echo ""
  echo "Note: cloudflared failed, so this fell back to localhost.run."
  [ -n "$CF_ERR" ] && echo "      cloudflared said: ${CF_ERR}"
  echo "      localhost.run free tunnels throttle large audio files and rotate URLs."
fi
echo ""
echo "Press Ctrl+C to stop."

wait "$TUNNEL_PID"
