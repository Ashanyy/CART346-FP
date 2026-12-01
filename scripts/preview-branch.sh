#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE_URL="$(git -C "$ROOT" remote get-url origin)"

# Extract owner/repo from https or ssh remote URL
REPO_SLUG="$(printf '%s' "$REMOTE_URL" | sed -E 's#^(https?://github\.com/|git@github\.com:)##; s#\.git$##')"
OWNER="${REPO_SLUG%%/*}"
REPO="${REPO_SLUG#*/}"
PAGES_BASE="https://$(printf '%s' "$OWNER" | tr '[:upper:]' '[:lower:]').github.io/${REPO}"

slugify() {
  printf '%s' "$1" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'
}

usage() {
  cat <<'EOF'
Usage:
  ./scripts/preview-branch.sh <folder-with-score.json> [ROOM]
  ./scripts/preview-branch.sh --list
  ./scripts/preview-branch.sh --clean <name-or-folder>

Publishes any local piece folder (even outside this repo, e.g. ~/Desktop/piece)
to a temporary GitHub branch `preview-<name>` without touching `main` or your
current branch, then prints the links to test on GitHub Pages with the
Simulator and mobile phones across any network.
EOF
}

if [ $# -lt 1 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
  usage
  exit 0
fi

if [ "$1" = "--list" ]; then
  git -C "$ROOT" ls-remote --heads origin 'preview-*' \
    | awk '{sub("refs/heads/", "", $2); print $2}'
  exit 0
fi

if [ "$1" = "--clean" ]; then
  if [ $# -lt 2 ]; then
    echo "Specify a preview name or folder to delete (run --list to see active ones)." >&2
    exit 1
  fi
  RAW="$2"
  RAW="${RAW#preview-}"
  SLUG="$(slugify "$(basename "$RAW")")"
  BRANCH="preview-${SLUG}"
  git -C "$ROOT" push origin --delete "$BRANCH"
  echo "Deleted remote branch: ${BRANCH}"
  exit 0
fi

SRC_DIR="$1"
if [ ! -d "$SRC_DIR" ]; then
  echo "Folder not found: $SRC_DIR" >&2
  exit 1
fi
SRC_DIR="$(cd "$SRC_DIR" && pwd)"

if [ ! -f "$SRC_DIR/score.json" ]; then
  echo "No score.json found in: $SRC_DIR" >&2
  exit 1
fi

if [ -n "${2:-}" ]; then
  ROOM="$(printf '%s' "$2" | tr '[:lower:]' '[:upper:]')"
else
  CHARS="ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  ROOM=""
  for _ in 1 2 3 4; do
    ROOM+="${CHARS:RANDOM%${#CHARS}:1}"
  done
fi

SLUG="$(slugify "$(basename "$SRC_DIR")")"
if [ -z "$SLUG" ]; then
  echo "Could not derive a branch name from: $SRC_DIR" >&2
  exit 1
fi
BRANCH="preview-${SLUG}"

TMP="$(mktemp -d -t preview-branch.XXXXXX)"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

# Copy piece files, skipping .git and macOS metadata
rsync -a --exclude='.git' --exclude='.DS_Store' --exclude='._*' "$SRC_DIR/" "$TMP/"

git -C "$TMP" init -q
git -C "$TMP" checkout -q -b "$BRANCH"
git -C "$TMP" add -A
git -C "$TMP" commit -q -m "Temporary rehearsal preview: ${SLUG}"
git -C "$TMP" push -q --force "$REMOTE_URL" "HEAD:refs/heads/${BRANCH}"

PIECE_URL="https://github.com/${REPO_SLUG}/tree/${BRANCH}"
CONDUCTOR_URL="${PAGES_BASE}/app/conductor.html?room=${ROOM}"
PERFORMER_URL="${PAGES_BASE}/app/index.html?room=${ROOM}"

if command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$PIECE_URL" | pbcopy
  COPIED=" (copied to clipboard)"
else
  COPIED=""
fi

echo ""
echo "Published:  ${BRANCH} (does not touch main)"
echo "Piece link: ${PIECE_URL}${COPIED}"
echo "            -> Paste this into Conductor's 'Load from link' box"
echo ""
echo "Conductor:  ${CONDUCTOR_URL}"
echo "Performer:  ${PERFORMER_URL}"
echo "            -> Use Performer link in Simulator; scan QR code on phones"
echo ""
echo "When done:  ./scripts/preview-branch.sh --clean ${SLUG}"
echo ""
