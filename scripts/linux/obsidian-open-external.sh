#!/usr/bin/env bash
# External Markdown Viewer — Linux companion script
# Called by the OS when a .md file is double-clicked outside the vault.
# Encodes the file path and opens it via the obsidian://external-open protocol.

set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <path-to-markdown-file>"
  exit 1
fi

FILE_PATH=$(realpath -- "$1" 2>/dev/null || readlink -f -- "$1" 2>/dev/null || true)
if [ -z "$FILE_PATH" ]; then
  _dir=$(cd "$(dirname -- "$1")" 2>/dev/null && pwd -P || true)
  if [ -n "$_dir" ]; then
    FILE_PATH="$_dir/$(basename -- "$1")"
  else
    FILE_PATH="$1"
  fi
fi

if [ ! -f "$FILE_PATH" ]; then
  echo "Error: File not found or inaccessible: ${FILE_PATH:-$1}" >&2
  exit 1
fi

ENCODED_PATH=$(
  python3 -c "import urllib.parse, sys; print(urllib.parse.quote(sys.argv[1], safe=''))" "$FILE_PATH" 2>/dev/null || \
  python -c "import urllib, sys; print(urllib.quote(sys.argv[1], safe=''))" "$FILE_PATH" 2>/dev/null || \
  perl -MURI::Escape -e "print URI::Escape::uri_escape_utf8(\$ARGV[0]);" "$FILE_PATH" 2>/dev/null || \
  printf '%s' "$FILE_PATH" | jq -sRr @uri 2>/dev/null || {
    echo "Error: No URL encoding tool found. Install python3, python, perl, or jq." >&2
    exit 1
  }
)

PROTOCOL="obsidian://external-open?file=$ENCODED_PATH"

open_uri() {
  local uri="$1"
  if command -v xdg-open &> /dev/null; then
    nohup xdg-open "$uri" > /dev/null 2>&1 &
    return 0
  fi
  if command -v gio &> /dev/null; then
    nohup gio open "$uri" > /dev/null 2>&1 &
    return 0
  fi
  if command -v kde-open &> /dev/null; then
    nohup kde-open "$uri" > /dev/null 2>&1 &
    return 0
  fi
  if command -v gnome-open &> /dev/null; then
    nohup gnome-open "$uri" > /dev/null 2>&1 &
    return 0
  fi
  return 1
}

if ! open_uri "$PROTOCOL"; then
  echo "Error: No suitable URI opener found. Install xdg-utils or gvfs-bin." >&2
  exit 1
fi

echo "Opened: $1"
