#!/usr/bin/env bash
# Install the External Markdown Viewer companion script on Linux.
# Creates a .desktop entry and optionally sets it as the default .md handler.

set -euo pipefail

cleanup() {
  echo "Installation interrupted. Restoring previous configuration..."
  if [ -n "${BACKUP_FILE:-}" ] && [ -f "$BACKUP_FILE" ]; then
    # Only restore if we are still the current handler — the backup may be
    # from an earlier install, and the user may have set a different handler
    # manually since then (same guard as the uninstall path).
    CURRENT_HANDLER=$(xdg-mime query default text/markdown 2>/dev/null || echo "")
    if [ "$CURRENT_HANDLER" = "external-markdown-viewer.desktop" ]; then
      PREVIOUS_HANDLER=$(cat "$BACKUP_FILE")
      if xdg-mime default "$PREVIOUS_HANDLER" text/markdown 2>/dev/null; then
        echo "Restored handler: $PREVIOUS_HANDLER"
      fi
    fi
  fi
  exit 130
}
trap cleanup INT TERM HUP QUIT

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_PATH="$SCRIPT_DIR/obsidian-open-external.sh"
APPLICATIONS_DIR="$HOME/.local/share/applications"
DESKTOP_FILE="$APPLICATIONS_DIR/external-markdown-viewer.desktop"
ICON_NAME="external-markdown-viewer"
ICON_SOURCE="$SCRIPT_DIR/$ICON_NAME.svg"
ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"
ICON_FILE="$ICON_DIR/$ICON_NAME.svg"

UNINSTALL=false
if [ "${1:-}" = "--uninstall" ]; then
  UNINSTALL=true
fi

BACKUP_FILE="${XDG_CACHE_HOME:-$HOME/.cache}/external-markdown-viewer-mime-backup"

if [ "$UNINSTALL" = true ]; then
  echo "Uninstalling External Markdown Viewer..."

  if [ -f "$DESKTOP_FILE" ]; then
    rm "$DESKTOP_FILE"
    echo "Removed: $DESKTOP_FILE"
  fi

  if [ -f "$BACKUP_FILE" ]; then
    PREVIOUS_HANDLER=$(cat "$BACKUP_FILE")
    CURRENT_HANDLER=$(xdg-mime query default text/markdown 2>/dev/null || echo "")
    if [ "$CURRENT_HANDLER" = "external-markdown-viewer.desktop" ]; then
      if xdg-mime default "$PREVIOUS_HANDLER" text/markdown 2>/dev/null; then
        echo "Restored previous .md handler: $PREVIOUS_HANDLER"
        rm "$BACKUP_FILE"
      else
        echo "Warning: failed to restore previous .md handler ($PREVIOUS_HANDLER); backup kept at $BACKUP_FILE" >&2
      fi
    else
      rm "$BACKUP_FILE"
    fi
  fi

  if [ -f "$ICON_FILE" ]; then
    rm "$ICON_FILE"
    echo "Removed icon: $ICON_FILE"
    gtk-update-icon-cache -f -t "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor" || true
  fi

  update-desktop-database "$APPLICATIONS_DIR" || true

  echo "Uninstall complete."
  exit 0
fi

if [ ! -f "$SCRIPT_PATH" ]; then
  echo "Error: Companion script not found at $SCRIPT_PATH"
  exit 1
fi

if ! command -v xdg-mime &> /dev/null; then
  echo "Warning: xdg-mime not found. Install xdg-utils for automatic MIME setup." >&2
fi

if ! command -v update-desktop-database &> /dev/null; then
  echo "Warning: update-desktop-database not found. Install desktop-file-utils." >&2
fi

chmod +x "$SCRIPT_PATH"
echo "Made script executable: $SCRIPT_PATH"

mkdir -p "$APPLICATIONS_DIR"

if [ -f "$ICON_SOURCE" ]; then
  mkdir -p "$ICON_DIR"
  cp "$ICON_SOURCE" "$ICON_FILE"
  gtk-update-icon-cache -f -t "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor" || true
  echo "Installed icon: $ICON_FILE"
else
  echo "Warning: icon not found at $ICON_SOURCE; desktop entry will use a generic icon." >&2
fi

cat > "$DESKTOP_FILE" << DESKTOP_EOF
[Desktop Entry]
Name=External Markdown Viewer
Comment=Open .md files in Obsidian even when outside the vault
Exec="$SCRIPT_PATH" %f
Icon=$ICON_NAME
Terminal=false
Type=Application
MimeType=text/markdown;text/x-markdown;
Categories=TextEditor;Office;
StartupWMClass=obsidian
StartupNotify=false
NoDisplay=false
DESKTOP_EOF

echo "Created desktop entry: $DESKTOP_FILE"

update-desktop-database "$APPLICATIONS_DIR" || true
echo "Updated desktop database"

CURRENT_HANDLER=$(xdg-mime query default text/markdown 2>/dev/null || echo "")
if [ -n "$CURRENT_HANDLER" ] && [ "$CURRENT_HANDLER" != "external-markdown-viewer.desktop" ]; then
  mkdir -p "$(dirname "$BACKUP_FILE")"
  echo "$CURRENT_HANDLER" > "$BACKUP_FILE"
  echo "Backed up current .md handler: $CURRENT_HANDLER"
fi

echo ""
echo "=== Installation Complete ==="
echo ""
echo "You can now:"
echo "  1. Right-click any .md file → 'Open With' → 'External Markdown Viewer'"
echo "  2. To make it the default, run:"
echo "     xdg-mime default external-markdown-viewer.desktop text/markdown"
echo ""
echo "Make sure Obsidian is running and the plugin is enabled for best results."
