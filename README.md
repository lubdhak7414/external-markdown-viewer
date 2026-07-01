# External Markdown Viewer

Open and edit `.md` files from **outside** your Obsidian vault, using Obsidian's real editor. Pair with the companion scripts to set Obsidian as your default `.md` handler.

## How It Works

```
External .md  ──OS script──▶  obsidian://external-open?file=…  ──plugin──▶
   resolveSafePath ▶ vault check ▶ (in vault) open note │ (outside) mirror ▶ real editor ⇄ disk
```

1. Double-click a `.md` file on your system
2. The OS companion script URL-encodes the path and opens `obsidian://external-open?file=<encoded-path>`
3. The plugin validates the path (security checks), detects it's outside the vault
4. Creates an in-vault mirror copy, opens it in Obsidian's real markdown editor
5. Edits sync back to the original file on autosave/close

## Installation

### Plugin

1. Copy `plugin/` to your Obsidian vault's `.obsidian/plugins/external-markdown-viewer/` directory
2. Enable the plugin in Obsidian Settings → Community Plugins

### Companion Scripts

#### Linux
```bash
cd scripts/linux
./install.sh
```

#### macOS
```bash
cd scripts/macos
./install.sh
```

#### Windows (Run as Administrator)
```cmd
cd scripts\windows
install.bat
```

## Commands

| Command | Description |
|---------|-------------|
| Open External File | Native file picker to select a `.md` file |
| Open external file from clipboard | Opens the file path currently in your clipboard |
| Reveal external file in File Manager | Shows the original file in your OS file manager |
| Import external file to Vault | Copies the external file into your vault |

## Settings

- **Show external badge**: Display an "EXTERNAL" badge on mirrored files
- **Confirm before opening**: Show a confirmation dialog before opening external files
- **Watched directories**: Add directories to watch for new `.md` files

## Security

The plugin blocks access to:
- Sensitive dotfiles (`.ssh`, `.gnupg`, `.aws`, `.config`) — always blocked
- System directories (`/etc`, `/dev`, `/proc`, `/sys`, `/boot`, etc.) — blocked outside `$HOME`
- Windows system paths (`C:\Windows`, `C:\Program Files`)

Symlinks are resolved via `realpathSync` before validation to prevent TOCTOU attacks.

## Development

```bash
cd plugin
npm install
npm run dev       # esbuild watch mode
npm run build     # production build
npm run lint      # eslint (quality gate)
```

## License

MIT
