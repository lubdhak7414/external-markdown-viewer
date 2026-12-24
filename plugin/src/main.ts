import { Plugin, Notice, Platform, TFile } from "obsidian";
import { DEFAULT_SETTINGS, ExternalMarkdownViewerSettings, ExternalMarkdownViewerSettingTab } from "./settings";
import { ExternalFileView, VIEW_TYPE_EXTERNAL } from "./external-file-view";
import { registerProtocolHandler } from "./protocol-handler";
import { FileWatcherManager } from "./file-watcher";
import { MirrorManager } from "./mirror-manager";
import fs from "fs";
import path from "path";

function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export default class ExternalMarkdownViewer extends Plugin {
  settings: ExternalMarkdownViewerSettings;
  fileWatcherManager: FileWatcherManager;
  mirrorManager: MirrorManager;
  private openQueue: Promise<void> = Promise.resolve();

  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE_EXTERNAL, (leaf) => new ExternalFileView(leaf, this));

    this.addCommand({
      id: "open-external-file",
      name: "Open External File",
      callback: () => this.openExternalFilePicker(),
    });

    this.addCommand({
      id: "open-external-file-from-clipboard",
      name: "Open external file from clipboard path",
      callback: () => this.openFromClipboard(),
    });

    this.addCommand({
      id: "reveal-external-file-in-fm",
      name: "Reveal external file in File Manager",
      checkCallback: (checking: boolean) => {
        const original = this.mirrorManager?.getOriginalForActiveFile();
        if (!original) return false;
        if (!checking) {
          this.revealInFileManager(original);
        }
        return true;
      },
    });

    this.addCommand({
      id: "import-external-file-to-vault",
      name: "Import external file to Vault",
      checkCallback: (checking: boolean) => {
        const original = this.mirrorManager?.getOriginalForActiveFile();
        if (!original) return false;
        if (!checking) {
          this.importToVault(original);
        }
        return true;
      },
    });

    this.addRibbonIcon("folder-open", "Open External File", () => this.openExternalFilePicker());

    this.addSettingTab(new ExternalMarkdownViewerSettingTab(this.app, this));

    registerProtocolHandler(this);

    this.fileWatcherManager = new FileWatcherManager(this);
    this.fileWatcherManager.startAll();

    this.mirrorManager = new MirrorManager(this);
    await this.mirrorManager.onload();
  }

  onunload() {
    this.fileWatcherManager?.stopAll();
    this.mirrorManager?.onunload();
  }

  async loadSettings() {
    try {
      const data = await this.loadData();
      this.settings = Object.assign(
        {},
        DEFAULT_SETTINGS,
        data && typeof data === "object" ? data : {}
      );
      if (!Array.isArray(this.settings.watchedDirectories)) {
        this.settings.watchedDirectories = [];
      }
      this.settings.watchedDirectories = this.settings.watchedDirectories.filter(
        (d): d is string => typeof d === "string"
      );
    } catch (e) {
      console.error("External Markdown Viewer: Failed to load settings", e);
      this.settings = { ...DEFAULT_SETTINGS };
    }
  }

  async saveSettings() {
    try {
      await this.saveData(this.settings);
    } catch (e) {
      console.error("External Markdown Viewer: Failed to save settings", e);
      new Notice("Failed to save settings. Check console for details.");
    }
  }

  private getTypedAdapter(): { getBasePath: () => string; getFullPath: (p: string) => string } | null {
    const adapter = this.app.vault.adapter;
    if (adapter && "getBasePath" in adapter && typeof (adapter as any).getBasePath === "function") {
      return adapter as any;
    }
    return null;
  }

  getFullPath(vaultRelativePath: string): string | null {
    try {
      const adapter = this.app.vault.adapter;
      if (adapter && "getFullPath" in adapter && typeof (adapter as any).getFullPath === "function") {
        return (adapter as any).getFullPath(vaultRelativePath);
      }
      return null;
    } catch {
      return null;
    }
  }

  isPathInVault(absolutePath: string): boolean {
    try {
      const vaultPath = this.getVaultBasePath();
      if (!vaultPath) return false;
      // Compare real paths: the vault may be reached through a symlink.
      const normalizedPath = realPath(absolutePath).replace(/\\/g, "/");
      const normalizedVault = realPath(vaultPath).replace(/\\/g, "/");
      const withSep = normalizedVault.endsWith("/") ? normalizedVault : normalizedVault + "/";
      return (
        normalizedPath.startsWith(withSep) ||
        normalizedPath === normalizedVault
      );
    } catch {
      return false;
    }
  }

  // One open at a time; files opened together must all open.
  openExternalFile(filePath: string): Promise<void> {
    this.openQueue = this.openQueue.then(() => this.openNow(filePath));
    return this.openQueue;
  }

  private async openNow(filePath: string): Promise<void> {
    try {
      const resolvedPath = path.resolve(filePath);

      if (!fs.existsSync(resolvedPath)) {
        new Notice(`File not found: ${resolvedPath}`);
        return;
      }

      if (this.isPathInVault(resolvedPath)) {
        const vaultPath = this.getVaultBasePath();
        if (vaultPath) {
          const relativePath = path.relative(realPath(vaultPath), realPath(resolvedPath)).replace(/\\/g, "/");
          const file = this.app.vault.getAbstractFileByPath(relativePath);
          if (file instanceof TFile) {
            await this.app.workspace.getLeaf(false).openFile(file);
            return;
          }
          const fallback = this.app.vault.getFiles().find(
            (f) => f.path === relativePath || f.path.replace(/\\/g, "/") === relativePath.replace(/\\/g, "/")
          );
          if (fallback) {
            await this.app.workspace.getLeaf(false).openFile(fallback);
            return;
          }
          console.warn(
            `External Markdown Viewer: File ${resolvedPath} is in vault but not indexed; falling through to external view`
          );
        }
      }

      await this.mirrorManager.openExternal(resolvedPath);
    } catch (e) {
      console.error("External Markdown Viewer: Error opening file", e);
      new Notice(`Error opening file: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private getVaultBasePath(): string | null {
    try {
      const adapter = this.getTypedAdapter();
      return adapter?.getBasePath() ?? null;
    } catch {
      return null;
    }
  }

  async openExternalFilePicker(): Promise<void> {
    if (!Platform.isDesktop) {
      new Notice("File picker is only available on desktop");
      return;
    }

    try {
      // dialog is a main-process API; Obsidian's renderer reaches it via remote.
      const electron = await import("electron");
      const dialog = electron.remote?.dialog ?? electron.dialog;
      const result = await dialog.showOpenDialog({
        title: "Select Markdown File",
        filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
        properties: ["openFile"],
      });

      if (!result.canceled && result.filePaths.length > 0) {
        await this.openExternalFile(result.filePaths[0]);
      }
    } catch (e) {
      console.error("External Markdown Viewer: File picker error", e);
      new Notice("Could not open file picker: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  async openFromClipboard(): Promise<void> {
    try {
      const text = await navigator.clipboard.readText();
      const trimmed = text.trim();

      if (trimmed.length === 0) {
        new Notice("Clipboard is empty");
        return;
      }

      const os = await import("os");
      const resolved = path.resolve(trimmed.replace(/^~/, os.homedir()));

      if (fs.existsSync(resolved)) {
        const ext = path.extname(resolved).toLowerCase();
        if (ext !== ".md" && ext !== ".markdown") {
          new Notice("Clipboard path is not a markdown file");
          return;
        }
        await this.openExternalFile(resolved);
      } else {
        new Notice("Clipboard content is not a valid file path");
      }
    } catch (e) {
      console.error("External Markdown Viewer: Clipboard error", e);
      new Notice(`Could not read clipboard: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async revealInFileManager(filePath: string): Promise<void> {
    if (!Platform.isDesktop) {
      new Notice("Reveal in file manager is only available on desktop");
      return;
    }
    try {
      const { shell } = await import("electron");
      shell.showItemInFolder(filePath);
    } catch (e) {
      new Notice(`Could not open file manager: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async importToVault(filePath: string): Promise<void> {
    if (!Platform.isDesktop) {
      new Notice("Import to vault is only available on desktop");
      return;
    }
    try {
      // Include what was typed but not yet saved to the file.
      await this.mirrorManager.flush(filePath);

      let content: string;
      try {
        content = await fs.promises.readFile(filePath, "utf-8");
      } catch (e) {
        new Notice(`Could not read file: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }

      const fileName = path.basename(filePath);
      const ext = path.extname(fileName);
      const base = fileName.slice(0, -ext.length);

      // vault.create() registers the file in Obsidian's index synchronously
      // (unlike a raw fs write, which is only picked up later by Obsidian's
      // own async file watcher), so the returned TFile can be opened right away.
      let vaultRelative = fileName;
      let counter = 0;
      let file: TFile | null = null;
      while (counter < 100 && !file) {
        try {
          file = await this.app.vault.create(vaultRelative, content);
        } catch {
          counter++;
          vaultRelative = `${base} (${counter})${ext}`;
        }
      }
      if (!file) {
        new Notice("Could not import: too many files with that name in the vault");
        return;
      }

      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(`Imported to vault: ${file.name}`);
    } catch (e) {
      new Notice(`Failed to import file: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
