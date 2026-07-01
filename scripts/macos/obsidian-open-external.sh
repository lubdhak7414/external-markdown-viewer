#!/usr/bin/env bash
# External Markdown Viewer — macOS companion script
# Called when a .md file is double-clicked outside the vault.
# Encodes the file path and opens it via the obsidian://external-open protocol.

set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <path-to-markdown-file>"
  exit 1
fi

FILE_PATH=$(realpath -- "$1" 2>/dev/null || true)
if [ -z "$FILE_PATH" ]; then
  FILE_PATH="$(cd "$(dirname -- "$1")" 2>/dev/null && pwd -P)/$(basename -- "$1")"
fi
if [ ! -f "$FILE_PATH" ]; then
  FILE_PATH="$1"
fi

if [ ! -f "$FILE_PATH" ]; then
  echo "Error: File not found: $FILE_PATH"
  exit 1
fi

ENCODED_PATH=$(python3 -c "import urllib.parse, sys; print(urllib.parse.quote(sys.argv[1], safe=''))" "$FILE_PATH" 2>/dev/null || \
  python -c "import urllib, sys; print(urllib.quote(sys.argv[1], safe=''))" "$FILE_PATH" 2>/dev/null || \
  perl -MURI::Escape -e "print URI::Escape::uri_escape_utf8(\$ARGV[0]);" "$FILE_PATH" 2>/dev/null || \
  printf '%s' "$FILE_PATH" | jq -sRr @uri 2>/dev/null || {
    echo "Error: No URL encoding tool found (install python3, python, perl, or jq)" >&2
    exit 1
  })

PROTOCOL="obsidian://external-open?file=$ENCODED_PATH"

if ! open "$PROTOCOL" 2>/dev/null; then
  echo "Error: Failed to open protocol URL for file: $FILE_PATH" >&2
  echo "Make sure Obsidian is running and the External Markdown Viewer plugin is enabled." >&2
  exit 1
fi

echo "Opened: $1"
