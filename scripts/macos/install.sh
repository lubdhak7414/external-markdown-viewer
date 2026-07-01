#!/usr/bin/env bash
# Install the External Markdown Viewer companion script on macOS.
# Creates a minimal .app bundle that wraps the opener script, then
# uses duti to register it as the default .md handler.

set -euo pipefail

cleanup() {
  if [ -n "${ICONSET_DIR:-}" ] && [ -d "$ICONSET_DIR" ]; then
    rm -rf "$ICONSET_DIR"
  fi
  exit 130
}
trap cleanup INT TERM HUP QUIT

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_PATH="$SCRIPT_DIR/obsidian-open-external.sh"
APP_NAME="External Markdown Viewer"
APP_DIR="$HOME/Applications/$APP_NAME.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
INFO_PLIST="$CONTENTS_DIR/Info.plist"
APP_BINARY="$MACOS_DIR/opener"
ICON_SOURCE="$SCRIPT_DIR/external-markdown-viewer.svg"
ICON_NAME="external-markdown-viewer"

UNINSTALL=false
if [ "${1:-}" = "--uninstall" ]; then
  UNINSTALL=true
fi

if [ "$UNINSTALL" = true ]; then
  echo "Uninstalling External Markdown Viewer..."

  LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

  if [ -n "$HOME" ] && [ -d "$APP_DIR" ]; then
    if [ -x "$LSREGISTER" ]; then
      "$LSREGISTER" -u "$APP_DIR" 2>/dev/null || true
    fi
    rm -rf "$APP_DIR"
    echo "Removed: $APP_DIR"
  fi

  ICON_CACHE_DIR="${HOME}/Library/Caches/com.apple.iconservices"
  if [ -d "$ICON_CACHE_DIR" ]; then
    rm -f "$ICON_CACHE_DIR"/com.external-markdown-viewer* 2>/dev/null || true
  fi

  BACKUP_FILE="${HOME}/.cache/external-markdown-viewer-mime-backup"
  if [ -f "$BACKUP_FILE" ]; then
    PREVIOUS_HANDLER=$(cat "$BACKUP_FILE")
    if command -v duti &> /dev/null; then
      CURRENT_HANDLER=$(duti -x md 2>/dev/null | grep -E '^\w+\.\w+' | head -1 || echo "")
      if [ "$CURRENT_HANDLER" = "com.external-markdown-viewer" ]; then
        if duti -s "$PREVIOUS_HANDLER" md all 2>/dev/null; then
          echo "Restored previous handler: $PREVIOUS_HANDLER"
          rm "$BACKUP_FILE"
        else
          echo "Warning: failed to restore previous handler ($PREVIOUS_HANDLER); backup kept at $BACKUP_FILE" >&2
        fi
      else
        rm "$BACKUP_FILE"
      fi
    else
      echo "Warning: duti not found; cannot restore previous handler automatically. Backup kept at $BACKUP_FILE" >&2
      echo "Manually reset .md associations in Finder → Get Info, or install duti and re-run --uninstall."
    fi
  elif command -v duti &> /dev/null; then
    duti -r md 2>/dev/null || true
    duti -r markdown 2>/dev/null || true
    echo "Removed file association for .md files"
  else
    echo "duti not found. Manually reset .md associations in Finder → Get Info."
  fi

  echo "Uninstall complete."
  exit 0
fi

if [ ! -f "$SCRIPT_PATH" ]; then
  echo "Error: Companion script not found at $SCRIPT_PATH"
  exit 1
fi

chmod +x "$SCRIPT_PATH"
echo "Made script executable: $SCRIPT_PATH"

# Create minimal .app bundle
mkdir -p "$RESOURCES_DIR" "$MACOS_DIR"

ICNS_FILE=""
if [ -f "$ICON_SOURCE" ]; then
  cp "$ICON_SOURCE" "$RESOURCES_DIR/$ICON_NAME.svg"
  echo "Installed SVG icon: $RESOURCES_DIR/$ICON_NAME.svg"

  # Generate .icns for proper Finder icon using built-in macOS tools
  if command -v qlmanage &> /dev/null && command -v iconutil &> /dev/null && command -v sips &> /dev/null; then
    ICONSET_DIR=$(mktemp -d "${TMPDIR:-/tmp}/${ICON_NAME}.iconset.XXXXXX")
    trap 'rm -rf "${ICONSET_DIR:-}" 2>/dev/null || true' EXIT

    if qlmanage -t -s 1024 -o "$ICONSET_DIR" "$ICON_SOURCE" &>/dev/null; then
      BASE_IMAGE=$(ls "$ICONSET_DIR"/*.{png,tiff} 2>/dev/null | head -1) || true
      if [ -n "$BASE_IMAGE" ]; then
        if [[ "$BASE_IMAGE" == *.tiff ]]; then
          sips -s format png "$BASE_IMAGE" --out "${BASE_IMAGE%.tiff}.png" &>/dev/null || true
          BASE_IMAGE="${BASE_IMAGE%.tiff}.png"
        fi
        # 1024x1024 is intentionally not a standalone iconset entry:
        # Apple's .iconset format only reaches it via icon_512x512@2x.png,
        # and an "icon_1024x1024.png" file is invalid and can make
        # iconutil reject the whole set.
        for SIZE in 16 32 128 256 512; do
          DST="$ICONSET_DIR/icon_${SIZE}x${SIZE}.png"
          cp "$BASE_IMAGE" "$DST" || true
          sips -z "$SIZE" "$SIZE" "$DST" &>/dev/null || true
          DST2X="$ICONSET_DIR/icon_${SIZE}x${SIZE}@2x.png"
          DOUBLE=$((SIZE * 2))
          cp "$BASE_IMAGE" "$DST2X" || true
          sips -z "$DOUBLE" "$DOUBLE" "$DST2X" &>/dev/null || true
        done

        if iconutil -c icns -o "$RESOURCES_DIR/$ICON_NAME.icns" "$ICONSET_DIR" 2>/dev/null; then
          ICNS_FILE="$ICON_NAME.icns"
          echo "Generated app icon: $RESOURCES_DIR/$ICON_NAME.icns"
        fi
      fi
    fi
    rm -rf "$ICONSET_DIR"
  fi
else
  echo "Warning: icon not found at $ICON_SOURCE; app bundle will have no custom icon." >&2
fi

ICON_PLIST_ENTRY=""
if [ -n "$ICNS_FILE" ]; then
  ICON_PLIST_ENTRY="  <key>CFBundleIconFile</key>
  <string>$ICNS_FILE</string>"
fi

cat > "$INFO_PLIST" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>opener</string>
${ICON_PLIST_ENTRY}
  <key>CFBundleIdentifier</key>
  <string>com.external-markdown-viewer</string>
  <key>CFBundleName</key>
  <string>$APP_NAME</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeExtensions</key>
      <array>
        <string>md</string>
        <string>markdown</string>
      </array>
      <key>CFBundleTypeName</key>
      <string>Markdown File</string>
      <key>CFBundleTypeRole</key>
      <string>Viewer</string>
      <key>LSHandlerRank</key>
      <string>Alternate</string>
    </dict>
  </array>
</dict>
</plist>
EOF

# Copy the opener script into the app bundle
cp "$SCRIPT_PATH" "$MACOS_DIR/obsidian-open-external.sh"
chmod +x "$MACOS_DIR/obsidian-open-external.sh"

# Create the executable wrapper
cat > "$APP_BINARY" << 'WRAPPER_EOF'
#!/usr/bin/env bash
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/obsidian-open-external.sh" "$@"
WRAPPER_EOF

chmod +x "$APP_BINARY"
echo "Created app bundle: $APP_DIR ($APP_BINARY)"

# Register app bundle with LaunchServices
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ -x "$LSREGISTER" ]; then
  "$LSREGISTER" -f "$APP_DIR" 2>/dev/null || true
fi

BACKUP_FILE="${HOME}/.cache/external-markdown-viewer-mime-backup"

if command -v duti &> /dev/null; then
  CURRENT_HANDLER=$(duti -x md 2>/dev/null | grep -E '^\w+\.\w+' | head -1 || echo "")
  if [ -n "$CURRENT_HANDLER" ] && [ "$CURRENT_HANDLER" != "com.external-markdown-viewer" ]; then
    mkdir -p "$(dirname "$BACKUP_FILE")"
    echo "$CURRENT_HANDLER" > "$BACKUP_FILE"
    echo "Backed up previous handler to $BACKUP_FILE"
  fi

  if ! duti -s com.external-markdown-viewer md all 2>/dev/null; then
    if ! duti -s com.external-markdown-viewer markdown all 2>/dev/null; then
      echo "Warning: duti registration failed. Try manually: see below." >&2
    fi
  fi
fi

echo ""
echo "=== Installation Complete ==="
echo ""
echo "External Markdown Viewer is now registered to handle .md files."
echo ""

if ! command -v duti &> /dev/null; then
  echo "NOTE: duti is not installed. To finish setup manually:"
  echo "  1. Right-click a .md file → Get Info"
  echo "  2. Under 'Open with:', select '$APP_NAME'"
  echo "  3. Click 'Change All...'"
  echo ""
  echo "  Or install duti and re-run:"
  echo "    brew install duti && $0"
  echo ""
fi

echo "If 'Open With' doesn't show the app, run:"
echo "  killall Finder"
echo "  If icons don't update, log out and back in."
echo ""
echo "Make sure Obsidian is running and the External Markdown Viewer plugin is enabled."
echo ""
echo "To revert, run: $0 --uninstall"
