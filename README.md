# External Markdown Viewer

Open and edit `.md` files from **outside** your Obsidian vault, using Obsidian's real editor. Pair with the companion scripts to set Obsidian as your default `.md` handler.

Requires Obsidian 1.5.0+ on desktop (Linux, macOS, Windows).

## How It Works

```
External .md  ──OS script──▶  obsidian://external-open?file=…  ──plugin──▶
   resolveSafePath ▶ vault check ▶ (in vault) open note │ (outside) mirror ▶ real editor ⇄ disk
```

1. Double-click a `.md` file on your system
2. The OS companion script URL-encodes the path and opens `obsidian://external-open?file=<encoded-path>`
3. The plugin validates the path (security checks), detects it's outside the vault
4. Creates an in-vault mirror copy, opens it in Obsidian's real markdown editor
5. Edits sync back to the original file on autosave, close and quit

If the original was changed by something else in the meantime, that version is kept next to it as `<name>.md.conflict-<time>.md`. Edits that could not be written back stay in `_external-mirror/` as `unsaved-*` files. After a crash, unsaved edits are written back automatically only on the device that made them; in a synced vault, other devices leave them alone.

## Installation

### Plugin

1. Build the plugin (see [Development](#development)) — `main.js` isn't checked into the repo
2. Copy `plugin/main.js`, `plugin/manifest.json`, and `plugin/styles.css` to your Obsidian vault's `.obsidian/plugins/external-markdown-viewer/` directory
3. Enable the plugin in Obsidian Settings → Community Plugins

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

- **Show external badge**: Display an "EXTERNAL" badge in the preview view (files opened in the real editor have no badge)
- **Confirm before opening**: Ask before opening a file requested through an `obsidian://external-open` link, which includes double-clicked files
- **Watched directories**: Add directories to watch for new `.md` files

## Security

The plugin blocks access to:
- Sensitive dotfiles (`.ssh`, `.gnupg`, `.aws`, `.config`) — always blocked
- System directories (`/etc`, `/dev`, `/proc`, `/sys`, `/boot`, etc.) — blocked outside `$HOME`
- Windows system paths (`C:\Windows`, `C:\Program Files`)

Symlinks are resolved via `realpathSync` before validation to prevent TOCTOU attacks.

## Limitations

- Desktop only, no mobile support
- Relative links/embeds in an external file resolve against the vault, not the file's real folder
- Renaming a vault note updates `[[links]]` to it inside any open external file too, and that change is saved to the original
- While a file is open, its mirror briefly appears in File Explorer / search / graph under `_external-mirror/` (cleaned up on close)
- Directory watching (`fs.watch`) is top-level only and can be unreliable on network mounts or in Docker

## Development

```bash
cd plugin
npm install
npm run dev       # esbuild watch mode
npm run lint      # eslint (quality gate, must be 0 errors)
```

Build with:

```bash
npm run build     # typecheck + production bundle
```

This produces `plugin/main.js` (gitignored), which Obsidian loads alongside
`manifest.json` and `styles.css`.

## License

MIT
