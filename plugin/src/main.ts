import { Plugin, Notice, Platform, TFile } from "obsidian";
import { DEFAULT_SETTINGS, ExternalMarkdownViewerSettings, ExternalMarkdownViewerSettingTab } from "./settings";
import { ExternalFileView, VIEW_TYPE_EXTERNAL } from "./external-file-view";
import { registerProtocolHandler } from "./protocol-handler";
import { FileWatcherManager } from "./file-watcher";
import fs from "fs";
import path from "path";

export default class ExternalMarkdownViewer extends Plugin {
  settings: ExternalMarkdownViewerSettings;
  fileWatcherManager: FileWatcherManager;
  private openInProgress = false;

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

    this.addRibbonIcon("folder-open", "Open External File", () => this.openExternalFilePicker());

    this.addSettingTab(new ExternalMarkdownViewerSettingTab(this.app, this));

    registerProtocolHandler(this);

    this.fileWatcherManager = new FileWatcherManager(this);
    this.fileWatcherManager.startAll();
  }

  onunload() {
    this.fileWatcherManager?.stopAll();
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_EXTERNAL);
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
      const normalizedPath = absolutePath.replace(/\\/g, "/");
      const normalizedVault = vaultPath.replace(/\\/g, "/");
      const withSep = normalizedVault.endsWith("/") ? normalizedVault : normalizedVault + "/";
      return (
        normalizedPath.startsWith(withSep) ||
        normalizedPath === normalizedVault
      );
    } catch {
      return false;
    }
  }

  async openExternalFile(filePath: string): Promise<void> {
    if (this.openInProgress) {
      return;
    }
    this.openInProgress = true;
    try {
      const resolvedPath = path.resolve(filePath);

      if (!fs.existsSync(resolvedPath)) {
        new Notice(`File not found: ${resolvedPath}`);
        return;
      }

      if (this.isPathInVault(resolvedPath)) {
        const vaultPath = this.getVaultBasePath();
        if (vaultPath) {
          const relativePath = path.relative(vaultPath, resolvedPath).replace(/\\/g, "/");
          const file = this.app.vault.getAbstractFileByPath(relativePath);
          if (file instanceof TFile) {
            await this.app.workspace.getLeaf(false).openFile(file);
            return;
          }
        }
      }

      // Out-of-vault: open in the external file view
      const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_EXTERNAL);
      if (leaves.length > 0) {
        const view = leaves[0].view;
        if (view instanceof ExternalFileView) {
          await view.loadExternalFile(resolvedPath);
          this.app.workspace.revealLeaf(leaves[0]);
          return;
        }
      }

      const leaf = this.app.workspace.getLeaf(false);
      await leaf.setViewState({
        type: VIEW_TYPE_EXTERNAL,
        active: true,
      });
      const newView = leaf.view;
      if (newView instanceof ExternalFileView) {
        await newView.loadExternalFile(resolvedPath);
      }
    } catch (e) {
      console.error("External Markdown Viewer: Error opening file", e);
      new Notice(`Error opening file: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.openInProgress = false;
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
      const { dialog } = await import("electron");
      const win = (this.app as any).workspace.containerEl?.win;
      const result = await dialog.showOpenDialog(win || undefined, {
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
}
